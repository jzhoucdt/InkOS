"""OpenID Connect authorization code flow with PKCE."""

import base64
import hashlib
import json
import os
import secrets
import time
from urllib.parse import urlencode, urlsplit
from uuid import uuid4

from fastapi import FastAPI, HTTPException, Response
import httpx
from pydantic import BaseModel, Field

from ..db import Database, SeatLimitError
from ..env import get_env


class Authorize(BaseModel):
    redirectUri: str | None = Field(default=None, max_length=2048)


class Callback(Authorize):
    code: str = Field(min_length=1, max_length=8192)
    state: str = Field(min_length=1, max_length=256)
    codeVerifier: str = Field(pattern=r"^[a-zA-Z0-9._~-]{43,128}$")


def _redirect(requested: str | None, configured: str) -> str:
    uri = requested or configured
    if uri in {"folven-canvas://auth/callback", "inkos://auth/callback"}:
        return uri
    try:
        parsed = urlsplit(uri)
        if (parsed.hostname and parsed.username is None and not parsed.fragment
                and not any(c.isspace() or c == "\\" for c in uri)):
            if uri == configured and parsed.scheme == "https":
                return uri
            if (parsed.scheme == "http" and parsed.hostname in {"127.0.0.1", "::1"}
                    and parsed.port and not parsed.query):
                return uri
    except ValueError:
        pass
    raise HTTPException(400, "Invalid OIDC redirect URI")


def _challenge(verifier: str) -> str:
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


def _provider_json(client, method, url, **kwargs):
    try:
        if not isinstance(url, str) or urlsplit(url).scheme != "https":
            raise ValueError
        response = client.request(method, url, **kwargs)
        if method == "POST" and response.status_code in (400, 401):
            raise HTTPException(401, "OIDC code exchange failed")
        result = response.raise_for_status().json()
        if not isinstance(result, dict):
            raise ValueError
        return result
    except (httpx.HTTPError, httpx.InvalidURL, ValueError) as exc:
        raise HTTPException(502, "Invalid OIDC provider response") from exc


def _verify(client, metadata, token, issuer, client_id, nonce):
    import jwt

    try:
        if not isinstance(token, str):
            raise ValueError
        header = jwt.get_unverified_header(token)
        algorithm = header["alg"]
        if algorithm not in ("RS256", "RS384", "RS512", "ES256", "ES384", "PS256"):
            raise ValueError
        jwks = _provider_json(client, "GET", metadata["jwks_uri"])
        keys = [
            key for key in jwks["keys"]
            if isinstance(key, dict) and key.get("use", "sig") == "sig"
            and key.get("alg", algorithm) == algorithm
            and ("kid" not in header or key.get("kid") == header["kid"])
        ]
        if len(keys) != 1:
            raise ValueError
        key = jwt.PyJWK.from_dict(keys[0], algorithm=algorithm)
        claims = jwt.decode(
            token, key, algorithms=[algorithm], audience=client_id, issuer=issuer,
            options={"require": ["iss", "aud", "exp", "sub", "nonce"]},
        )
        if not claims["sub"].strip() or claims["nonce"] != nonce:
            raise ValueError
        if "azp" in claims or (isinstance(claims["aud"], list) and len(claims["aud"]) > 1):
            if claims.get("azp") != client_id:
                raise ValueError
        return claims
    except (jwt.PyJWTError, TypeError, KeyError, ValueError, OverflowError) as exc:
        raise HTTPException(401, "Invalid OIDC ID token") from exc


def _verified(claims, name):
    value = claims.get(name)
    if claims.get(name + "_verified") is True and isinstance(value, str) and value.strip():
        return value.strip().casefold()
    return None


def _local_account(db, issuer, claims, org):
    """Preserve the account ID used by the sync log, even if contact details change."""
    subject = claims["sub"]
    email = _verified(claims, "email")
    phone = _verified(claims, "phone_number") or _verified(claims, "phone")
    lookup = "SELECT local_user_id FROM user_identities WHERE provider = ? AND external_sub = ?"
    with db.transaction(write=True) as run:
        linked = run(lookup, (issuer, subject)).fetchone()
        if linked:
            return linked["local_user_id"]
        # Existing local accounts store a case-folded username, including email/phone logins.
        matches = run("SELECT id FROM accounts WHERE username IN (?, ?)", (email, phone)).fetchall()
        if len(matches) > 1:
            raise HTTPException(409, "Verified contact details match different accounts")
        account_id = matches[0]["id"] if matches else uuid4().hex
        # Claim the unique identity before creating its account. Concurrent callbacks
        # then use the winning transaction, without leaving an orphan account.
        inserted = run(
            """INSERT INTO user_identities
               (id, provider, external_sub, local_user_id, org, email, phone, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (provider, external_sub) DO NOTHING""",
            (uuid4().hex, issuer, subject, account_id, org, email, phone, int(time.time())),
        )
        if inserted.rowcount == 0:
            return run(lookup, (issuer, subject)).fetchone()["local_user_id"]
        if not matches:
            db.create_oidc_account(
                run, account_id, f"oidc-{account_id}", secrets.token_bytes(16), secrets.token_bytes(32),
            )
        return account_id


def register_oidc_routes(app: FastAPI, db: Database, issue_token, transport: httpx.BaseTransport | None = None):
    issuer = os.getenv("OIDC_ISSUER", "").strip()
    client_id = os.getenv("OIDC_CLIENT_ID", "").strip()
    secret = os.getenv("OIDC_CLIENT_SECRET")
    redirect = os.getenv("OIDC_REDIRECT_URI", "").strip()
    scopes = os.getenv("OIDC_SCOPES", "openid profile email phone").split()
    allowed = {org.strip() for org in os.getenv("OIDC_ALLOWED_ORGS", "").split(",") if org.strip()}
    enabled = bool(issuer and client_id)

    def request_hash(state, uri, challenge):
        binding = json.dumps([issuer, client_id, state, uri, challenge])
        return hashlib.sha256(binding.encode()).hexdigest()

    def discover(client):
        if not enabled:
            raise HTTPException(404, "OIDC is disabled")
        metadata = _provider_json(client, "GET", issuer.rstrip("/") + "/.well-known/openid-configuration")
        if metadata.get("issuer") != issuer:
            raise HTTPException(502, "OIDC issuer mismatch")
        for name in ("authorization_endpoint", "token_endpoint", "jwks_uri"):
            url = metadata.get(name)
            if not isinstance(url, str) or not url.startswith("https://"):
                raise HTTPException(502, "Invalid OIDC endpoint")
        return metadata

    @app.get("/api/auth/oidc/config")
    def config():
        canonical_origin = (get_env("CANONICAL_ORIGIN", "") or "").strip()
        if not enabled:
            result = {"enabled": False, "supportsPkce": True}
            if canonical_origin:
                result["canonical_origin"] = canonical_origin
            return result
        with httpx.Client(transport=transport) as client:
            metadata = discover(client)
        result = {
            "enabled": True, "issuer": issuer, "clientId": client_id, "scopes": scopes,
            "authorizationEndpoint": metadata["authorization_endpoint"], "supportsPkce": True,
        }
        if canonical_origin:
            result["canonical_origin"] = canonical_origin
        return result

    @app.post("/api/auth/oidc/authorize")
    def authorize(body: Authorize, response: Response):
        with httpx.Client(transport=transport) as client:
            endpoint = discover(client)["authorization_endpoint"]
        uri = _redirect(body.redirectUri, redirect)
        verifier = secrets.token_urlsafe(64)
        challenge = _challenge(verifier)
        state, nonce = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
        db.put_oidc_authorization(request_hash(state, uri, challenge), nonce, int(time.time()))
        query = urlencode({
            "response_type": "code", "client_id": client_id, "redirect_uri": uri,
            "scope": " ".join(scopes), "state": state, "nonce": nonce,
            "code_challenge": challenge, "code_challenge_method": "S256",
        })
        response.headers["Cache-Control"] = "no-store"
        url = endpoint + ("&" if "?" in endpoint else "?") + query
        return {"authorizeUrl": url, "state": state, "codeVerifier": verifier}

    @app.post("/api/auth/oidc/callback")
    def callback(body: Callback, response: Response):
        if not enabled:
            raise HTTPException(404, "OIDC is disabled")
        uri = _redirect(body.redirectUri, redirect)
        binding = request_hash(body.state, uri, _challenge(body.codeVerifier))
        nonce = db.consume_oidc_authorization(binding, int(time.time()))
        if nonce is None:
            raise HTTPException(400, "Invalid or expired OIDC authorization")
        data = {
            "grant_type": "authorization_code", "code": body.code, "client_id": client_id,
            "code_verifier": body.codeVerifier, "redirect_uri": uri,
        }
        with httpx.Client(transport=transport) as client:
            metadata = discover(client)
            auth = None
            if secret:
                methods = metadata.get("token_endpoint_auth_methods_supported", ["client_secret_basic"])
                if "client_secret_basic" in methods:
                    auth = (client_id, secret)
                elif "client_secret_post" in methods:
                    data["client_secret"] = secret
                else:
                    raise HTTPException(502, "Unsupported OIDC client authentication method")
            tokens = _provider_json(client, "POST", metadata["token_endpoint"], data=data, auth=auth)
            claims = _verify(client, metadata, tokens.get("id_token"), issuer, client_id, nonce)
        org = claims.get("org") or claims.get("owner")
        if (org is not None and not isinstance(org, str)) or (allowed and org not in allowed):
            raise HTTPException(403, "Organization is not allowed")
        response.headers["Cache-Control"] = "no-store"
        try:
            account_id = _local_account(db, issuer, claims, org)
        except SeatLimitError as exc:
            raise HTTPException(403, {
                "code": "SEAT_LIMIT_REACHED", "detail": "Seat limit reached",
                "seat_limit": exc.seat_limit, "active_seats": exc.active_seats,
            }) from exc
        return issue_token(account_id)
