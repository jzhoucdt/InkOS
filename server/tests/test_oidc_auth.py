import base64
import hashlib
import secrets
import time
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import parse_qs, urlsplit

from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient
import httpx
import jwt
import pytest

from server.app.db import Database
from server.app.main import create_app


PREFIX = "/api/auth/oidc"


@pytest.fixture(autouse=True)
def clear_oidc(monkeypatch):
    for key in ("ISSUER", "CLIENT_ID", "CLIENT_SECRET", "REDIRECT_URI", "SCOPES", "ALLOWED_ORGS"):
        monkeypatch.delenv("OIDC_" + key, raising=False)


@pytest.fixture(scope="module")
def signing_key():
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


class Provider:
    def __init__(self, monkeypatch, signing_key):
        self.issuer = "https://" + secrets.token_hex(8) + ".invalid"
        self.redirect = self.issuer + "/web/callback"
        self.client_id = secrets.token_hex(8)
        self.signing_key = signing_key
        self.public_key = jwt.algorithms.RSAAlgorithm.to_jwk(signing_key.public_key(), as_dict=True)
        self.claims = {
            "iss": self.issuer, "sub": secrets.token_hex(8), "aud": self.client_id,
            "exp": int(time.time()) + 600, "org": "inkos",
        }
        self.exchanges = []
        monkeypatch.setenv("OIDC_ISSUER", self.issuer)
        monkeypatch.setenv("OIDC_CLIENT_ID", self.client_id)
        monkeypatch.setenv("OIDC_REDIRECT_URI", self.redirect)

    def handle(self, request):
        assert str(request.url).startswith(self.issuer + "/")
        if request.url.path == "/.well-known/openid-configuration":
            return httpx.Response(200, json={
                "issuer": self.issuer, "authorization_endpoint": self.issuer + "/authorize",
                "token_endpoint": self.issuer + "/token", "jwks_uri": self.issuer + "/keys",
            })
        if request.url.path == "/keys":
            return httpx.Response(200, json={"keys": [self.public_key]})
        assert request.method == "POST" and request.url.path == "/token"
        self.exchanges.append(request)
        token = jwt.encode(self.claims, self.signing_key, algorithm="RS256")
        return httpx.Response(200, json={"id_token": token})

    def begin(self, client, redirect=None):
        uri = redirect or self.redirect
        result = client.post(PREFIX + "/authorize", json={"redirectUri": uri})
        assert result.status_code == 200
        body = result.json()
        query = parse_qs(urlsplit(body["authorizeUrl"]).query)
        assert query["redirect_uri"] == [uri]
        assert query["client_id"] == [self.client_id]
        assert query["state"] == [body["state"]]
        assert query["code_challenge_method"] == ["S256"]
        digest = hashlib.sha256(body["codeVerifier"].encode()).digest()
        assert query["code_challenge"] == [base64.urlsafe_b64encode(digest).decode().rstrip("=")]
        self.claims["nonce"] = query["nonce"][0]
        return {
            "code": secrets.token_urlsafe(24), "codeVerifier": body["codeVerifier"],
            "state": body["state"], "redirectUri": uri,
        }


@pytest.fixture
def provider(monkeypatch, signing_key):
    return Provider(monkeypatch, signing_key)


@pytest.fixture
def db(tmp_path):
    return Database(f"sqlite:///{tmp_path / 'auth.sqlite3'}")


def oidc_client(db, provider):
    return TestClient(create_app(db, require_auth=True, oidc_transport=httpx.MockTransport(provider.handle)))


def session_headers(response):
    assert response.status_code in (200, 201)
    return {"Authorization": "Bearer " + response.json()["access_token"]}


def test_disabled_local_auth(db):
    with TestClient(create_app(db, require_auth=True)) as client:
        assert client.get(PREFIX + "/config").json() == {"enabled": False, "supportsPkce": True}
        assert client.post(PREFIX + "/authorize", json={}).status_code == 404
        credentials = {"username": "local-user", "password": secrets.token_hex(16)}
        assert client.post("/api/auth/register", json=credentials).status_code == 201
        headers = session_headers(client.post("/api/auth/login", json=credentials))
        assert client.get("/api/auth/me", headers=headers).json()["username"] == credentials["username"]


def test_web_and_desktop_pkce(db, provider):
    with oidc_client(db, provider) as client:
        config = client.get(PREFIX + "/config").json()
        assert config == {
            "enabled": True, "issuer": provider.issuer, "clientId": provider.client_id,
            "authorizationEndpoint": provider.issuer + "/authorize",
            "supportsPkce": True, "scopes": ["openid", "profile", "email", "phone"],
        }
        for redirect in [provider.redirect, "inkos://auth/callback", "http://127.0.0.1:45123/callback"]:
            payload = provider.begin(client, redirect)
            assert client.post(PREFIX + "/callback", json=payload).status_code == 200
            exchange = parse_qs(provider.exchanges[-1].content.decode())
            assert exchange["redirect_uri"] == [redirect]
            assert exchange["code_verifier"] == [payload["codeVerifier"]]
            assert "client_secret" not in exchange
            assert client.post(PREFIX + "/callback", json=payload).status_code == 400
        for invalid in [provider.issuer + "/wrong", "inkos://wrong/callback", "http://127.0.0.1:0"]:
            assert client.post(PREFIX + "/authorize", json={"redirectUri": invalid}).status_code == 400
        with db.transaction() as run:
            assert run("SELECT COUNT(*) AS n FROM accounts").fetchone()["n"] == 1


@pytest.mark.parametrize("claim", ["email", "phone_number"])
def test_verified_contact_preserves_existing_data(db, provider, claim):
    username = "reader@" + urlsplit(provider.issuer).hostname if claim == "email" else "+15550000123"
    with oidc_client(db, provider) as client:
        credentials = {"username": username, "password": secrets.token_hex(12)}
        local = session_headers(client.post("/api/auth/register", json=credentials))
        original = client.get("/api/auth/me", headers=local).json()
        client.put("/api/sync/session", headers=local, json={"open": "existing"})
        provider.claims.update({claim: username.upper(), claim + "_verified": True})
        headers = session_headers(client.post(PREFIX + "/callback", json=provider.begin(client)))
        assert client.get("/api/auth/me", headers=headers).json() == original
        session = client.get("/api/sync/session", headers=headers).json()
        assert session["sessionState"] == {"open": "existing"}
        provider.claims.pop(claim)
        same = session_headers(client.post(PREFIX + "/callback", json=provider.begin(client)))
        assert client.get("/api/auth/me", headers=same).json() == original
        with db.transaction() as run:
            rows = run("SELECT * FROM user_identities").fetchall()
            assert len(rows) == 1
            assert rows[0]["provider"] == provider.issuer
            assert rows[0]["local_user_id"] == original["accountId"]


def test_unverified_email_cannot_claim_existing_account(db, provider):
    email = "reader@" + urlsplit(provider.issuer).hostname
    provider.claims.update(email=email, email_verified="false")
    with oidc_client(db, provider) as client:
        credentials = {"username": email, "password": secrets.token_hex(12)}
        local = session_headers(client.post("/api/auth/register", json=credentials))
        headers = session_headers(client.post(PREFIX + "/callback", json=provider.begin(client)))
        assert client.get("/api/auth/me", headers=headers).json() != client.get("/api/auth/me", headers=local).json()


@pytest.mark.parametrize("allowed,denied", [("inkos", "demo-workspace"), ("demo-workspace", "inkos")])
def test_org_isolation_including_linked_identities(db, provider, monkeypatch, allowed, denied):
    monkeypatch.setenv("OIDC_ALLOWED_ORGS", allowed)
    provider.claims.pop("org")
    with oidc_client(db, provider) as client:
        assert client.post(PREFIX + "/callback", json=provider.begin(client)).status_code == 403
        provider.claims["owner"] = allowed
        assert client.post(PREFIX + "/callback", json=provider.begin(client)).status_code == 200
        provider.claims["org"] = denied
        assert client.post(PREFIX + "/callback", json=provider.begin(client)).status_code == 403


@pytest.mark.parametrize("field", ["iss", "aud", "sub", "exp", "nonce", "signature"])
def test_invalid_id_token_rejected(db, provider, field):
    with oidc_client(db, provider) as client:
        body = provider.begin(client)
        if field == "signature":
            provider.signing_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        else:
            provider.claims[field] = 0 if field == "exp" else ""
        assert client.post(PREFIX + "/callback", json=body).status_code == 401
        with db.transaction() as run:
            assert run("SELECT id FROM accounts").fetchone() is None


def test_verifier_and_redirect_are_bound_before_exchange(db, provider):
    with oidc_client(db, provider) as client:
        for name, value in [("codeVerifier", secrets.token_urlsafe(64)), ("redirectUri", "inkos://auth/callback")]:
            payload = provider.begin(client)
            payload[name] = value
            assert client.post(PREFIX + "/callback", json=payload).status_code == 400
        assert not provider.exchanges


def test_callback_on_another_worker_uses_one_time_state(db, provider, monkeypatch):
    secret = secrets.token_urlsafe(32)
    monkeypatch.setenv("OIDC_CLIENT_SECRET", secret)
    with oidc_client(db, provider) as first, oidc_client(Database(db.url), provider) as second:
        payload = provider.begin(first)
        assert second.post(PREFIX + "/callback", json=payload).status_code == 200
        assert first.post(PREFIX + "/callback", json=payload).status_code == 400
        auth = provider.exchanges[0].headers["Authorization"]
        assert base64.b64decode(auth.removeprefix("Basic ")).decode() == f"{provider.client_id}:{secret}"
        expired = provider.begin(first)
        with db.transaction(write=True) as run:
            run("UPDATE oidc_authorizations SET expires_at = 0")
        assert second.post(PREFIX + "/callback", json=expired).status_code == 400
        assert len(provider.exchanges) == 1


def test_seat_limit_registration_is_transactional_under_race(db, monkeypatch):
    monkeypatch.setenv("MAX_SEATS", "2")
    with TestClient(create_app(db, require_auth=True)) as client:
        def register(index):
            return client.post("/api/auth/register", json={
                "username": f"race-{index}", "password": secrets.token_urlsafe(16),
            })

        with ThreadPoolExecutor(max_workers=6) as pool:
            responses = list(pool.map(register, range(6)))
        assert sum(response.status_code == 201 for response in responses) == 2
        denied = [response for response in responses if response.status_code == 403]
        assert len(denied) == 4
        assert all(response.json()["detail"]["code"] == "SEAT_LIMIT_REACHED" for response in denied)
        assert all(response.json()["detail"]["seat_limit"] == 2 for response in denied)
        with db.transaction() as run:
            assert run("SELECT COUNT(*) AS count FROM accounts").fetchone()["count"] == 2


def test_oidc_seat_limit_blocks_new_account_but_allows_existing_user(db, provider, monkeypatch):
    monkeypatch.setenv("SEAT_LIMIT", "1")
    provider.claims.update(email="member@example.test", email_verified=True)
    with oidc_client(db, provider) as client:
        registered = client.post("/api/auth/register", json={
            "username": "member@example.test", "password": secrets.token_urlsafe(16),
        })
        assert registered.status_code == 201
        existing = client.post(PREFIX + "/callback", json=provider.begin(client))
        assert existing.status_code == 200, existing.text
        provider.claims.update(email="new-member@example.test", sub=secrets.token_urlsafe(8))
        denied = client.post(PREFIX + "/callback", json=provider.begin(client))
        assert denied.status_code == 403
        assert denied.json()["detail"]["code"] == "SEAT_LIMIT_REACHED"
        with db.transaction() as run:
            assert run("SELECT COUNT(*) AS count FROM accounts").fetchone()["count"] == 1
