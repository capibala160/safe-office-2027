"""Stateless openJiuwen review worker. Only risk metadata crosses the boundary."""
import hmac
import os
import sys
from importlib import import_module
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel, Field

router = APIRouter()
root = os.getenv("SAFE_OFFICE_JIUWEN_ROOT")
if root:
    # Load just the standalone routing components from the trusted source tree.
    # The full Runner imports additional LLM, storage and document dependencies.
    source = Path(root).resolve(strict=True)
    runtime = source / "openjiuwen/core/multi_agent/team_runtime"
    sys.path.insert(0, str(source))
    sys.path.insert(0, str(runtime))
    try:
        MessageEnvelope = import_module("envelope").MessageEnvelope
        SubscriptionManager = import_module("subscription_manager").SubscriptionManager
        import openjiuwen
    finally:
        del sys.path[:2]


class Finding(BaseModel):
    id: str = Field(pattern=r"^OP[0-9]{1,5}$")
    risk: str = Field(max_length=16)
    status: str = Field(max_length=16)
    cited: bool


class Assignment(BaseModel):
    session: str = Field(pattern=r"^[a-zA-Z0-9_-]{1,100}$")
    topic: Literal["evidence", "risk", "dissent"]
    findings: list[Finding] = Field(max_length=256)


def authorize(authorization):
    token = os.getenv("SAFE_OFFICE_AI_TOKEN")
    if not root or not token:
        raise HTTPException(503, "Team worker disabled")
    if not hmac.compare_digest(authorization.encode(), f"Bearer {token}".encode()):
        raise HTTPException(401, "Unauthorized")


def evidence(item):
    return not item.cited or item.status == "待核实"


def risk(item):
    return item.risk in ("高", "严重") and item.status != "已缓解"


def dissent(item):
    return item.status in ("已缓解", "已证实") and not item.cited


experts = {"evidence": evidence, "risk": risk, "dissent": dissent}


@router.get("/v1/team")
def capabilities(authorization: str = Header(default="")):
    authorize(authorization)
    return {"runtime": openjiuwen.__version__, "skills": list(experts)}


@router.post("/v1/team")
def review(data: Assignment, authorization: str = Header(default="")):
    authorize(authorization)
    subscriptions = SubscriptionManager()
    for name in experts:
        subscriptions.subscribe(name, "review." + name)
    message = MessageEnvelope(message_id=data.session + "-" + data.topic,
                              message=data.findings, sender="chair",
                              topic_id="review." + data.topic, session_id=data.session)
    recipients = subscriptions.get_subscribers(message.topic_id)
    member, = recipients
    flagged = [item.id for item in message.message if experts[member](item)]
    return {"member": member, "session": message.session_id, "ids": flagged,
            "runtime": openjiuwen.__version__}
