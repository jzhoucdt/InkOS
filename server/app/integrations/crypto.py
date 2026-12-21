"""Authenticated encryption and purpose-bound signed tokens for integrations."""

import base64
import hashlib
import hmac
import json
import logging
import os
from pathlib import Path
import secrets
import time

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from ..env import get_env, get_env_first

logger = logging.getLogger(__name__)
_dev_key = None
_warned = False


if "IntegrationCryptoError" not in globals():
    class IntegrationCryptoError(ValueError):
        """Raised when an integration secret or signed token cannot be trusted."""


def _raw_secret():
    value = get_env_first(("FOLVEN_INTEGRATION_SECRET", "INTERNAL_SERVICE_TOKEN", "BAIDU_NETDISK_SECRET_KEY"))
    if value:
        return value
    configured_data_dir = (get_env("DATA_DIR", "") or "").strip()
    configured_db_path = (get_env("DB_PATH", "") or "").strip()
    if configured_data_dir:
        data_dir = Path(configured_data_dir)
    elif configured_db_path:
        data_dir = Path(configured_db_path).parent
    else:
        data_dir = Path(__file__).resolve().parents[2] / "data"
    data_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    secret_path = data_dir / ".integration_secret"
    try:
        secret = secret_path.read_text(encoding="ascii").strip()
        if len(bytes.fromhex(secret)) != 32:
            raise ValueError("invalid integration secret length")
        if os.name == "posix":
            os.chmod(secret_path, 0o600)
        return secret
    except FileNotFoundError:
        secret = secrets.token_hex(32)
        try:
            descriptor = os.open(secret_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(descriptor, "w", encoding="ascii") as stream:
                stream.write(secret)
        except FileExistsError:
            return secret_path.read_text(encoding="ascii").strip()
        return secret


def _derive(domain):
    raw = _raw_secret()
    if isinstance(raw, bytes):
        raw = raw.hex()
    return hashlib.sha256(domain + raw.encode("utf-8")).digest()


def encrypt_secret(value):
    payload = value if isinstance(value, bytes) else json.dumps(value, ensure_ascii=False).encode("utf-8")
    nonce = os.urandom(12)
    encrypted = AESGCM(_derive(b"inkos-integration-aesgcm-v1:")).encrypt(nonce, payload, None)
    return "v1:" + base64.urlsafe_b64encode(nonce + encrypted).decode("ascii")


def decrypt_secret(ciphertext):
    try:
        if not isinstance(ciphertext, str) or not ciphertext.startswith("v1:"):
            raise ValueError
        raw = base64.urlsafe_b64decode(ciphertext[3:].encode("ascii"))
        if len(raw) < 29:
            raise ValueError
        plaintext = AESGCM(_derive(b"inkos-integration-aesgcm-v1:")).decrypt(raw[:12], raw[12:], None)
        try:
            return json.loads(plaintext.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return plaintext
    except Exception as exc:
        raise IntegrationCryptoError("Unable to decrypt integration secret") from exc


def encrypt_json(value):
    return encrypt_secret(value)


def decrypt_json(ciphertext):
    result = decrypt_secret(ciphertext)
    if not isinstance(result, dict):
        raise IntegrationCryptoError("Integration secret payload is invalid")
    return result


def sign_token(purpose, payload, ttl_seconds):
    now = int(time.time())
    body = {**payload, "purpose": purpose, "exp": now + int(ttl_seconds)}
    encoded = base64.urlsafe_b64encode(json.dumps(body, separators=(",", ":"), sort_keys=True).encode()).rstrip(b"=")
    signature = hmac.new(_derive(b"inkos-integration-hmac-v1:"), encoded, hashlib.sha256).digest()
    return encoded.decode("ascii") + "." + base64.urlsafe_b64encode(signature).rstrip(b"=").decode("ascii")


def verify_token(purpose, token):
    try:
        encoded_text, signature_text = token.split(".", 1)
        encoded = encoded_text.encode("ascii")
        signature = base64.urlsafe_b64decode(signature_text + "=" * (-len(signature_text) % 4))
        expected = hmac.new(_derive(b"inkos-integration-hmac-v1:"), encoded, hashlib.sha256).digest()
        if not hmac.compare_digest(signature, expected):
            raise ValueError
        payload = json.loads(base64.urlsafe_b64decode(encoded_text + "=" * (-len(encoded_text) % 4)))
        if payload.get("purpose") != purpose or int(payload.get("exp", 0)) <= int(time.time()):
            raise ValueError
        return payload
    except Exception as exc:
        raise IntegrationCryptoError("Invalid or expired integration token") from exc
