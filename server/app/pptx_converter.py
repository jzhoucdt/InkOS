"""Upload validation and cold-start conversion for PowerPoint files."""

from dataclasses import dataclass
from email.message import Message
from email.parser import HeaderParser
from email.policy import compat32
from email.utils import collapse_rfc2231_value
import logging
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
from typing import Literal
import unicodedata
from urllib.parse import urlsplit, urlunsplit

from .env import get_env, get_env_bool


PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
PPT_MIME = "application/vnd.ms-powerpoint"
PDF_MAGIC = b"%PDF-"
_FORMATS = {
    ".pptx": (PPTX_MIME, b"PK\x03\x04"),
    ".ppt": (PPT_MIME, b"\xd0\xcf\x11\xe0"),
}
_RAW_TYPES = {PPTX_MIME, PPT_MIME, "application/octet-stream"}
_CONVERT_PATH = "/api/convert/pptx"
_DEFAULT_MAX_BYTES = 80 * 1024 * 1024
_DEFAULT_TIMEOUT = 45.0
_HEADER_END = re.compile(rb"\r?\n\r?\n")
logger = logging.getLogger(__name__)


class UploadError(ValueError):
    """The upload is missing or has an invalid presentation format."""


class ConversionError(RuntimeError):
    """The local converter failed to generate a PDF."""


@dataclass(frozen=True)
class PresentationUpload:
    data: bytes
    stem: str
    extension: str

    @property
    def filename(self) -> str:
        return f"{self.stem}{self.extension}"

    @property
    def content_type(self) -> str:
        return _FORMATS[self.extension][0]

    @property
    def content_disposition(self) -> str:
        return f'inline; filename="{self.stem}.pdf"'


@dataclass(frozen=True)
class LocalEngine:
    backend: Literal["powerpoint", "libreoffice", "wps"]
    executable: str


def max_upload_bytes() -> int:
    try:
        limit = int(get_env("PPTX_MAX_BYTES", str(_DEFAULT_MAX_BYTES)) or str(_DEFAULT_MAX_BYTES))
    except ValueError:
        return _DEFAULT_MAX_BYTES
    return limit if limit > 0 else _DEFAULT_MAX_BYTES


def conversion_timeout() -> float:
    try:
        timeout = float(get_env("PPTX_TIMEOUT", str(_DEFAULT_TIMEOUT)) or str(_DEFAULT_TIMEOUT))
    except ValueError:
        return _DEFAULT_TIMEOUT
    if math.isnan(timeout):
        return _DEFAULT_TIMEOUT
    return min(300.0, max(5.0, timeout))


def upstream_url() -> str | None:
    url = (get_env("PPTX_CONVERTER_URL", "") or "").strip()
    if not url and get_env_bool("PPTX_USE_OCR_HOST", False, truthy=("1", "true", "yes")):
        url = (
            (get_env("OCR_UPSTREAM_URL", "") or "").strip()
            or (get_env("UPSTREAM_OCR_URL", "") or "").strip()
        )
    if not url:
        return None
    try:
        parts = urlsplit(url)
    except ValueError:
        return url
    path = parts.path.rstrip("/")
    if not path.endswith(_CONVERT_PATH):
        path += _CONVERT_PATH
    return urlunsplit(parts._replace(path=path))


def upstream_secret() -> str:
    return (
        (get_env("PPTX_CONVERTER_SECRET", "") or "").strip()
        or (get_env("OCR_SECRET", "") or "").strip()
        or (get_env("UPSTREAM_OCR_SECRET", "") or "").strip()
    )


def _disposition_params(headers: Message) -> tuple[str | None, str | None]:
    name = None
    filename = None
    extended_filename = None
    for key, value in headers.get_params(header="content-disposition", failobj=[]):
        if key == "name" and isinstance(value, str):
            name = value
        elif key == "filename":
            if isinstance(value, tuple):
                try:
                    extended_filename = collapse_rfc2231_value(value, errors="strict")
                except UnicodeError:
                    pass
            else:
                filename = value
    return name, extended_filename or filename


def _multipart_file(body: bytes, boundary: str | None) -> tuple[bytes, str | None]:
    # RFC 2046 allows up to 70 ASCII boundary characters and no trailing space.
    if boundary is None or not re.fullmatch(r"[0-9A-Za-z'()+_,./:=? -]{0,69}[0-9A-Za-z'()+_,./:=?-]", boundary):
        raise UploadError("Invalid multipart boundary")
    delimiter = re.compile(rb"(?m)^--" + re.escape(boundary.encode("ascii")) + rb"(--)?[ \t]*(?:\r?\n|\Z)")
    part_start = None
    file_part = None
    for match in delimiter.finditer(body):
        if part_start is not None and file_part is None:
            # The newline immediately preceding the delimiter belongs to the
            # delimiter, so remove just that newline from the part.
            part_end = match.start() - (2 if body[match.start() - 2 : match.start()] == b"\r\n" else 1)
            separator = _HEADER_END.search(body, part_start, part_end)
            if separator is not None:
                header_bytes = body[part_start : separator.start()]
                try:
                    header_text = header_bytes.decode("utf-8")
                except UnicodeDecodeError:
                    header_text = header_bytes.decode("latin-1")
                headers = HeaderParser(policy=compat32).parsestr(header_text)
                name, filename = _disposition_params(headers)
                if headers.get_content_disposition() == "form-data" and name == "file":
                    file_part = separator.end(), part_end, filename
        if match.group(1):
            if file_part is not None:
                start, end, filename = file_part
                return body[start:end], filename
            break
        part_start = match.end()
    raise UploadError("Multipart upload is missing a file part or a closing boundary")


def parse_upload(
    body: bytes,
    *,
    content_type: str | None = None,
    filename: str | None = None,
    x_filename: str | None = None,
    content_disposition: str | None = None,
) -> PresentationUpload:
    if not body:
        raise UploadError("Presentation upload is empty")
    headers = Message(policy=compat32)
    if content_type:
        headers["Content-Type"] = content_type
        media_type = headers.get_content_type()
    else:
        media_type = "application/octet-stream"
    if media_type == "multipart/form-data":
        body, part_filename = _multipart_file(body, headers.get_boundary())
        filename = part_filename or filename or x_filename
    elif media_type in _RAW_TYPES:
        if content_disposition:
            headers["Content-Disposition"] = content_disposition
        filename = filename or x_filename or _disposition_params(headers)[1]
    else:
        raise UploadError("Unsupported presentation upload Content-Type")
    if not body:
        raise UploadError("Presentation upload is empty")

    if filename:
        basename = filename.replace("\\", "/").rsplit("/", 1)[-1]
        stem, dot, suffix = basename.rpartition(".")
        extension = f"{dot}{suffix.lower()}"
        if extension not in _FORMATS:
            raise UploadError("Presentation filename must end in .pptx or .ppt")
        if not body.startswith(_FORMATS[extension][1]):
            raise UploadError("Presentation bytes do not match the filename extension")
        ascii_stem = unicodedata.normalize("NFKD", stem).encode("ascii", "ignore").decode("ascii")
        safe_stem = re.sub(r"[^A-Za-z0-9._-]+", "_", ascii_stem)[:120].strip("._-")
        return PresentationUpload(body, safe_stem or "presentation", extension)

    for extension, (_, signature) in _FORMATS.items():
        if body.startswith(signature):
            return PresentationUpload(body, "presentation", extension)
    raise UploadError("Presentation bytes do not match a .pptx or .ppt file")


def _windows_registered(prog_id: str) -> bool:
    import winreg

    try:
        with winreg.OpenKey(winreg.HKEY_CLASSES_ROOT, rf"{prog_id}\CLSID"):
            return True
    except OSError:
        return False


def _libreoffice_path() -> str | None:
    executable = shutil.which("soffice") or shutil.which("libreoffice")
    if executable:
        return executable
    if sys.platform == "win32":
        candidates = [
            Path(program_files) / "LibreOffice" / "program" / "soffice.exe"
            for variable in ("ProgramW6432", "ProgramFiles", "ProgramFiles(x86)")
            if (program_files := os.environ.get(variable))
        ]
    elif sys.platform == "darwin":
        app = Path("LibreOffice.app") / "Contents" / "MacOS" / "soffice"
        candidates = [Path("/Applications") / app, Path.home() / "Applications" / app]
    else:
        candidates = []
    return next((str(candidate) for candidate in candidates if candidate.is_file()), None)


def detect_local_engine() -> LocalEngine | None:
    windows = sys.platform == "win32"
    default = "powerpoint,libreoffice,wps" if windows else "libreoffice"
    engine_names = get_env("PPTX_LOCAL_ENGINES", default) or default
    for name in (entry.strip().lower() for entry in engine_names.split(",")):
        if name == "powerpoint" and windows and _windows_registered("PowerPoint.Application"):
            return LocalEngine("powerpoint", "powershell.exe")
        if name == "libreoffice" and (executable := _libreoffice_path()):
            return LocalEngine("libreoffice", executable)
        if name == "wps" and windows and _windows_registered("KWPP.Application"):
            return LocalEngine("wps", "powershell.exe")
    return None


_COM_SCRIPT = r"""
$ErrorActionPreference = 'Stop'
$inPath = $env:INKOS_PPTX_INPUT
$outPath = $env:INKOS_PPTX_OUTPUT
$alreadyRunning = @(Get-Process -Name __PROCESS_NAMES__ -ErrorAction SilentlyContinue).Count -gt 0
$app = $null
$presentations = $null
$pres = $null
$canQuit = $false
try {
    $app = New-Object -ComObject '__PROG_ID__'
    $presentations = $app.Presentations
    $canQuit = -not $alreadyRunning -and $presentations.Count -eq 0
    $pres = $presentations.Open($inPath, -1, 0, 0)
    $pres.SaveAs($outPath, 32)
} finally {
    try {
        if ($null -ne $pres) {
            try {
                $pres.Close()
            } finally {
                [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($pres)
            }
        }
    } finally {
        try {
            if ($canQuit -and $presentations.Count -eq 0) {
                $app.Quit()
            }
        } finally {
            if ($null -ne $presentations) {
                [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($presentations)
            }
            if ($null -ne $app) {
                [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($app)
            }
            [GC]::Collect(); [GC]::WaitForPendingFinalizers()
        }
    }
}
""".strip()


def _clean_work_dir(work_dir: Path, *, conversion_succeeded: bool) -> None:
    for _ in range(4):
        try:
            shutil.rmtree(work_dir)
            return
        except OSError:
            time.sleep(0.05)
    shutil.rmtree(work_dir, ignore_errors=conversion_succeeded)


def convert_local(upload: PresentationUpload, engine: LocalEngine, timeout_s: float) -> bytes:
    work_dir = None
    conversion_succeeded = False
    try:
        work_dir = Path(tempfile.mkdtemp(prefix="inkos-pptx-"))
        work_dir = work_dir.resolve()
        input_path = work_dir / f"input{upload.extension}"
        output_path = work_dir / "input.pdf"
        input_path.write_bytes(upload.data)
        env = None
        if engine.backend == "libreoffice":
            command = [
                engine.executable,
                "--headless",
                "--nologo",
                "--nofirststartwizard",
                "--nodefault",
                "--norestore",
                f"-env:UserInstallation={(work_dir / 'profile').as_uri()}",
                "--convert-to",
                "pdf",
                "--outdir",
                str(work_dir),
                str(input_path),
            ]
        else:
            if engine.backend == "powerpoint":
                prog_id, process_names = "PowerPoint.Application", "'POWERPNT'"
            else:
                prog_id, process_names = "KWPP.Application", "'wpp','kwpp'"
            script = _COM_SCRIPT.replace("__PROG_ID__", prog_id).replace("__PROCESS_NAMES__", process_names)
            command = [
                engine.executable,
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-STA",
                "-Command",
                script,
            ]
            env = {
                **os.environ,
                "INKOS_PPTX_INPUT": str(input_path),
                "INKOS_PPTX_OUTPUT": str(output_path),
            }
        subprocess.run(
            command,
            cwd=work_dir,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=True,
            timeout=timeout_s,
        )
        pdf = output_path.read_bytes()
        if not pdf.startswith(PDF_MAGIC):
            raise ConversionError("The local converter did not generate a valid PDF")
        conversion_succeeded = True
        return pdf
    except (OSError, subprocess.CalledProcessError) as exc:
        raise ConversionError("The local converter failed to generate a PDF") from exc
    finally:
        if work_dir is not None:
            try:
                _clean_work_dir(work_dir, conversion_succeeded=conversion_succeeded)
            except OSError:
                logger.warning("Failed to remove presentation conversion files", exc_info=True)
