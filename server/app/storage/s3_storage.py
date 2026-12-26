"""Path-style S3 API with SigV4 query authentication, including multipart uploads."""

import base64
from contextlib import suppress
import hashlib
import hmac
import time
from urllib.parse import quote, urlencode, urlsplit
from xml.etree import ElementTree as ET

import httpx

from .base import (
    DEFAULT_PART_SIZE, SHA256, ObjectMeta, PresignedDownload, PresignedMultipartUpload,
    PresignedPart, PresignedUpload, validate_content_md5, validate_key,
)


class S3CompatibleStorage:
    backend = "s3"

    def __init__(
        self, endpoint: str, bucket: str, access_key: str, secret_key: str, region: str = "us-east-1",
        *, session_token: str | None = None, client: httpx.Client | None = None,
    ):
        parsed = urlsplit(endpoint)
        if (parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username
                or parsed.query or parsed.fragment or not bucket or "/" in bucket
                or not access_key or not secret_key or not region):
            raise ValueError("Invalid S3 endpoint, bucket, credentials or region")
        self.host = parsed.netloc.lower()
        self.origin = f"{parsed.scheme}://{self.host}"
        self.bucket = bucket
        self.path = parsed.path.rstrip("/") + "/" + quote(bucket, safe="")
        self.access_key = access_key
        self.secret_key = secret_key
        self.session_token = session_token
        self.region = region
        self.client = client or httpx.Client(timeout=60)

    def close(self):
        self.client.close()

    def _sign(self, method, key, ttl=900, *, headers=None, query=None):
        validate_key(key)
        if not 1 <= ttl <= 604800:
            raise ValueError("Invalid S3 URL lifetime")
        now = int(time.time())
        stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(now))
        scope = [stamp[:8], self.region, "s3", "aws4_request"]
        path = self.path + "/" + quote(key, safe="/")
        normalized = {"host": self.host}
        for name, value in (headers or {}).items():
            if "\r" in value or "\n" in value:
                raise ValueError("Invalid S3 header")
            normalized[name.lower()] = " ".join(value.split())
        names = sorted(normalized)
        signed = ";".join(names)
        canonical_headers = "".join(f"{name}:{normalized[name]}\n" for name in names)
        params = {
            **(query or {}),
            "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
            "X-Amz-Credential": "/".join([self.access_key, *scope]),
            "X-Amz-Date": stamp,
            "X-Amz-Expires": str(ttl),
            "X-Amz-SignedHeaders": signed,
        }
        if self.session_token:
            params["X-Amz-Security-Token"] = self.session_token
        encoded = urlencode(sorted(params.items()), quote_via=quote)
        canonical = "\n".join([method, path, encoded, canonical_headers, signed, "UNSIGNED-PAYLOAD"])
        to_sign = "\n".join([
            "AWS4-HMAC-SHA256", stamp, "/".join(scope), hashlib.sha256(canonical.encode()).hexdigest(),
        ])
        signing_key = ("AWS4" + self.secret_key).encode()
        for component in scope:
            signing_key = hmac.digest(signing_key, component.encode(), "sha256")
        signature = hmac.new(signing_key, to_sign.encode(), "sha256").hexdigest()
        return f"{self.origin}{path}?{encoded}&X-Amz-Signature={signature}", now + ttl

    @staticmethod
    def _metadata(key, content_type):
        headers = {"Content-Type": content_type}
        digest = key.rsplit("/", 1)[-1]
        if SHA256.fullmatch(digest):
            headers["x-amz-meta-sha256"] = digest
            headers["x-oss-meta-sha256"] = digest
        return headers

    def presign_upload(self, key, size, content_type, content_md5=None, forbid_overwrite=True, ttl=900):
        validate_content_md5(content_md5)
        if size < 0:
            raise ValueError("Invalid object size")
        headers = self._metadata(key, content_type)
        headers.update({"Content-MD5": content_md5, "Content-Length": str(size)})
        if forbid_overwrite:
            headers.update({"x-oss-forbid-overwrite": "true", "If-None-Match": "*"})
        url, expires = self._sign("PUT", key, ttl, headers=headers)
        return PresignedUpload(url, expires, headers)

    def presign_download(self, key, ttl=1800, filename=None, supports_range=True, *, content_encoding=None):
        query = {}
        if filename:
            query["response-content-disposition"] = "attachment; filename*=UTF-8''" + quote(filename, safe="")
        if content_encoding:
            query["response-content-encoding"] = content_encoding
        url, expires = self._sign("GET", key, ttl, query=query)
        return PresignedDownload(url, expires, supports_range)

    def _initiate_multipart(self, key, content_type, ttl=900):
        headers = self._metadata(key, content_type)
        url, expires = self._sign("POST", key, ttl, headers=headers, query={"uploads": ""})
        response = self.client.post(url, headers=headers)
        response.raise_for_status()
        upload_id = ET.fromstring(response.content).findtext("{*}UploadId")
        if not upload_id:
            raise ValueError("Missing multipart upload ID")
        return upload_id, expires

    def presign_multipart_upload(self, key, size, content_type, part_size=DEFAULT_PART_SIZE, ttl=900):
        if not 5 * 1024**2 <= part_size <= 5 * 1024**3 or not 0 < size <= 10000 * part_size:
            raise ValueError("Unsupported multipart size or part count")
        upload_id, expires = self._initiate_multipart(key, content_type, ttl)
        parts = []
        for number, offset in enumerate(range(0, size, part_size), 1):
            headers = {"Content-Length": str(min(part_size, size - offset))}
            url, _ = self._sign(
                "PUT", key, ttl, headers=headers, query={"uploadId": upload_id, "partNumber": str(number)},
            )
            parts.append(PresignedPart(number, url, headers))
        return PresignedMultipartUpload(upload_id, parts, part_size, expires)

    def complete_multipart_upload(self, key, upload_id, parts):
        if not upload_id or not parts:
            raise ValueError("Missing upload ID or parts")
        root = ET.Element("CompleteMultipartUpload")
        for number, part in enumerate(parts, 1):
            if part["part_number"] != number or not part["etag"]:
                raise ValueError("Expected consecutive part numbers and ETags")
            entry = ET.SubElement(root, "Part")
            ET.SubElement(entry, "PartNumber").text = str(number)
            ET.SubElement(entry, "ETag").text = part["etag"]
        headers = {"Content-Type": "application/xml", "If-None-Match": "*", "x-oss-forbid-overwrite": "true"}
        url, _ = self._sign("POST", key, headers=headers, query={"uploadId": upload_id})
        response = self.client.post(url, content=ET.tostring(root, encoding="utf-8"), headers=headers)
        self._check_write(response, key)
        # S3 may return an embedded error after starting an HTTP 200 response.
        if ET.fromstring(response.content).tag.split("}")[-1] != "CompleteMultipartUploadResult":
            raise ValueError("S3 multipart completion failed")

    def abort_multipart_upload(self, key, upload_id):
        url, _ = self._sign("DELETE", key, query={"uploadId": upload_id})
        response = self.client.delete(url)
        if response.status_code != 404:
            response.raise_for_status()

    def promote_verified(self, source_key: str, destination_key: str, meta: ObjectMeta, content_type: str):
        """Publish a verified staging object using a single conditional, server-side part copy."""
        validate_key(source_key)
        if not meta.sha256 or destination_key.rsplit("/", 1)[-1] != meta.sha256:
            raise ValueError("Verified digest must match the destination blob key")
        if meta.size == 0:
            return self.put_bytes(destination_key, b"", content_type, forbid_overwrite=True)
        if not meta.etag or not 0 < meta.size <= 5 * 1024**3:
            raise ValueError("Single part copy requires a versioned object of up to 5 GiB")
        headers = {
            "x-amz-copy-source": quote(f"/{self.bucket}/{source_key}", safe="/"),
            "x-amz-copy-source-if-match": f'"{meta.etag}"',
        }
        upload_id, _ = self._initiate_multipart(destination_key, content_type)
        try:
            url, _ = self._sign(
                "PUT", destination_key, headers=headers, query={"uploadId": upload_id, "partNumber": "1"},
            )
            response = self.client.put(url, headers=headers)
            response.raise_for_status()
            etag = ET.fromstring(response.content).findtext("{*}ETag")
            if not etag:
                raise ValueError("S3 part copy failed")
            self.complete_multipart_upload(destination_key, upload_id, [{"part_number": 1, "etag": etag}])
        except Exception:
            # Keep the original failure if the provider has already discarded the upload.
            with suppress(httpx.HTTPError):
                self.abort_multipart_upload(destination_key, upload_id)
            raise

    @staticmethod
    def _check_write(response, key):
        if response.status_code in (409, 412):
            raise FileExistsError(key)
        response.raise_for_status()

    def put_bytes(self, key, data, content_type="application/octet-stream", content_md5=None, forbid_overwrite=False):
        actual = base64.b64encode(hashlib.md5(data).digest()).decode()
        if content_md5 is not None and actual != content_md5:
            raise ValueError("Content-MD5 mismatch")
        upload = self.presign_upload(key, len(data), content_type, actual, forbid_overwrite)
        response = self.client.put(upload.url, content=data, headers=upload.required_headers)
        self._check_write(response, key)

    def verify_object(self, key, expected_size=None, expected_sha256=None):
        url, _ = self._sign("HEAD", key)
        response = self.client.head(url)
        if response.status_code == 404:
            return None
        response.raise_for_status()
        size = int(response.headers["content-length"])
        if expected_size is not None and size != expected_size:
            return None
        etag = response.headers.get("etag", "")
        content_md5 = response.headers.get("content-md5")
        if expected_sha256 is not None:
            for header in ("x-amz-meta-sha256", "x-oss-meta-sha256"):
                if header in response.headers and response.headers[header] != expected_sha256:
                    return None
            # Metadata can be supplied by the sender. Hash the actual bytes, pinned to this version.
            headers = {"If-Match": etag} if etag else {}
            url, _ = self._sign("GET", key, headers=headers)
            digest = hashlib.sha256()
            md5 = hashlib.md5()
            received = 0
            with self.client.stream("GET", url, headers=headers) as source:
                if source.status_code in (404, 412):
                    return None
                source.raise_for_status()
                for chunk in source.iter_bytes():
                    received += len(chunk)
                    digest.update(chunk)
                    md5.update(chunk)
            if received != size or digest.hexdigest() != expected_sha256:
                return None
            content_md5 = base64.b64encode(md5.digest()).decode()
        return ObjectMeta(size, etag.strip('"'), expected_sha256, content_md5)

    def get_bytes(self, key):
        url, _ = self._sign("GET", key)
        response = self.client.get(url)
        if response.status_code == 404:
            return None
        response.raise_for_status()
        return response.content

    def get_range(self, key, start, end):
        if start < 0 or end < start:
            raise ValueError("Invalid byte range")
        headers = {"Range": f"bytes={start}-{end}"}
        url, _ = self._sign("GET", key, headers=headers)
        response = self.client.get(url, headers=headers)
        if response.status_code == 404:
            return None
        response.raise_for_status()
        if response.status_code != 206:
            raise ValueError("S3 server ignored Range")
        return response.content

    def delete(self, key):
        url, _ = self._sign("DELETE", key)
        response = self.client.delete(url)
        if response.status_code == 404:
            return False
        response.raise_for_status()
        return True
