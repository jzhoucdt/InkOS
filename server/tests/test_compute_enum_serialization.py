import json

import pytest

from server.app.compute.base import ComputeJobStatus, ComputeModel, ComputeTaskType, ProviderHealth


class ComputeSnapshot(ComputeModel):
    task_type: ComputeTaskType
    status: ComputeJobStatus
    health: ProviderHealth


@pytest.mark.parametrize(
    ("member", "expected"),
    [
        (ComputeTaskType.OCR, "ocr"),
        (ComputeTaskType.ASR, "asr"),
        (ComputeJobStatus.QUEUED, "queued"),
        (ComputeJobStatus.RUNNING, "running"),
        (ComputeJobStatus.SUCCEEDED, "succeeded"),
        (ComputeJobStatus.FAILED, "failed"),
        (ProviderHealth.AVAILABLE, "available"),
        (ProviderHealth.BUSY, "busy"),
        (ProviderHealth.UNAVAILABLE, "unavailable"),
    ],
)
def test_compute_enum_wire_value(member, expected):
    assert member.value == expected
    assert isinstance(member, str)
    assert str(member) == member.value
    assert json.dumps(member) == json.dumps(expected)


def test_compute_enum_pydantic_serialization():
    payload = {"taskType": "asr", "status": "running", "health": "busy"}
    snapshot = ComputeSnapshot.model_validate(payload)
    fields = snapshot.model_dump()
    assert fields["task_type"] is ComputeTaskType.ASR
    assert fields["status"] is ComputeJobStatus.RUNNING
    assert fields["health"] is ProviderHealth.BUSY

    expected = {"task_type": "asr", "status": "running", "health": "busy"}
    serialized = snapshot.model_dump(mode="json")
    assert serialized == expected
    assert all(type(value) is str for value in serialized.values())
    assert json.loads(snapshot.model_dump_json()) == expected
    assert json.loads(snapshot.model_dump_json(by_alias=True)) == payload
