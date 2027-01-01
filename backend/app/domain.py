from datetime import date, datetime, timezone
from typing import Annotated, Generic, Literal, TypeVar
from uuid import uuid4
from zoneinfo import ZoneInfo

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator, model_validator

from .countries import country_name

STAGES = [
    "new_lead",
    "follow_up",
    "order_received",
    "dispatched",
    "delivered",
    "closed",
]
Stage = Literal[
    "new_lead",
    "follow_up",
    "order_received",
    "dispatched",
    "delivered",
    "closed",
]
EntityType = Literal[
    "account", "contact", "record", "model", "sent_part",
    "engineer", "service_record", "service_attachment", "service_plan",
]
Text = Annotated[str, StringConstraints(strip_whitespace=True, max_length=10000)]
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
Identifier = Annotated[str, StringConstraints(pattern=r"^[a-zA-Z0-9_-]{10,160}$")]
StockQuantity = Annotated[int, Field(strict=True, ge=0, le=10**12)]
PartQuantity = Annotated[int, Field(strict=True, ge=1, le=10**12)]


def today() -> date:
    return datetime.now(ZoneInfo("Asia/Kolkata")).date()


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def record_stage_dates(record: dict) -> dict:
    dates = record["stageDates"]
    if record.get("workflowVersion", 1) not in (1, 2):
        return dates
    dates = dict(dates)
    if record.get("workflowVersion", 1) == 1:
        dates.pop("quotation_pending", None)
    quoted_on = dates.pop("quotation_sent", None)
    if quoted_on is not None:
        dates.setdefault("follow_up", quoted_on)
    return dates


class Problem(Exception):
    def __init__(self, message: str, status: int = 422, code: str = "invalid_operation"):
        super().__init__(message)
        self.message, self.status, self.code = message, status, code


class Model(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class MachineModelData(Model):
    name: Name

    @model_validator(mode="after")
    def real_model(self):
        if self.name.casefold() == "common":
            raise ValueError("Common is a product option, not a machine model.")
        return self


class AccountMachine(Model):
    id: Identifier
    name: Name
    modelId: Identifier
    serialNumber: Annotated[str, StringConstraints(max_length=200)] = ""
    manufacturingYear: int | None = Field(default=None, ge=1000)

    @model_validator(mode="after")
    def valid_year(self):
        if self.manufacturingYear and self.manufacturingYear > today().year:
            raise ValueError("Manufacturing year cannot be in the future.")
        return self


class AccountFields(Model):
    name: Name
    city: Annotated[str, StringConstraints(max_length=200)] = ""
    state: Annotated[str, StringConstraints(max_length=200)] = ""
    country: Annotated[str, StringConstraints(max_length=200)] = ""
    address: Text = ""
    taxReference: Annotated[str, StringConstraints(max_length=100)] = ""
    notes: Text = ""


class AccountInput(AccountFields):
    """Validate supplied countries without rewriting legacy stored accounts."""

    @field_validator("country")
    @classmethod
    def valid_country(cls, value):
        return country_name(value)


class AccountData(AccountFields):
    machines: list[AccountMachine] = Field(default_factory=list, max_length=200)

    @model_validator(mode="after")
    def machine_ids(self):
        if len({machine.id for machine in self.machines}) != len(self.machines):
            raise ValueError("Each machine must have a distinct identifier.")
        return self


class SalePart(Model):
    id: Identifier
    productId: Identifier
    machineId: Identifier | None = None
    quantity: PartQuantity | None = None


class NewSalePart(SalePart):
    quantity: PartQuantity


class PartsChange(Model):
    parts: list[SalePart] = Field(default_factory=list, max_length=100)
    reason: Text = ""

    @model_validator(mode="after")
    def distinct_parts(self):
        if len({part.id for part in self.parts}) != len(self.parts):
            raise ValueError("Each part line must have a distinct identifier.")
        if len({(part.productId, part.machineId) for part in self.parts}) != len(self.parts):
            raise ValueError("Choose each product/machine combination only once.")
        return self


class SentPartData(Model):
    accountId: Identifier
    accountName: Name
    productId: Identifier
    productName: Name
    productPartNumber: Text = ""
    machineId: Identifier | None = None
    machineName: Text = ""
    machineModelId: Identifier | None = None
    machineModelName: Text = ""
    serialNumber: Text = ""
    manufacturingYear: int | None = None
    sentOn: date
    source: Literal["sale", "manual"]
    sourceRecordId: Identifier | None = None
    sourceLineId: Identifier | None = None
    active: bool = True
    quantity: PartQuantity | None = None

    @model_validator(mode="after")
    def valid_source(self):
        if self.sentOn > today():
            raise ValueError("Delivery date cannot be in the future.")
        if self.source == "sale" and not (self.sourceRecordId and self.sourceLineId):
            raise ValueError("A sale delivery requires its source record and line.")
        if self.source == "manual" and (self.sourceRecordId or self.sourceLineId):
            raise ValueError("Manual deliveries cannot impersonate a sales record.")
        if self.machineId and not (self.machineName and self.machineModelId):
            raise ValueError("Machine deliveries require their machine snapshot.")
        return self


class ContactFields(Model):
    name: Name
    email: Annotated[str, StringConstraints(max_length=254)] = ""
    phone: Annotated[str, StringConstraints(max_length=80)] = ""
    designation: Annotated[str, StringConstraints(max_length=200)] = ""


class ContactData(ContactFields):
    accountId: Identifier
    spicPercentage: Annotated[float, Field(gt=0, le=100, allow_inf_nan=False)] | None = None


class SpicTerms(Model):
    contactId: Identifier
    contactName: Name
    contactPhone: Annotated[str, StringConstraints(max_length=80)] = ""
    percentage: Annotated[float, Field(gt=0, le=100, allow_inf_nan=False)]
    paid: bool = False
    paidOn: date | None = None

    @model_validator(mode="after")
    def payment_date(self):
        if self.paid != (self.paidOn is not None):
            raise ValueError("SPIC payment confirmation requires its actual date.")
        return self


class SpicPayment(Model):
    contactId: Identifier
    percentage: Annotated[float, Field(gt=0, le=100, allow_inf_nan=False)]
    paid: bool


class RecordFields(Model):
    accountId: Identifier
    contactId: Identifier | None = None
    productNotes: Text = ""
    notes: Text = ""
    quotationReference: Annotated[str, StringConstraints(max_length=100)] = ""


class NewRecord(RecordFields):
    acquiredOn: date | None = None
    parts: list[NewSalePart] = Field(default_factory=list, max_length=100)


class ProductNotesChange(Model):
    productNotes: Text


class DiscardChange(Model):
    reason: Text = Field(min_length=1)


class FollowUp(Model):
    note: Name | Text
    occurredOn: date | None = None
    nextFollowUpOn: date | None = None


class FollowUpEntry(Model):
    id: str
    note: str
    occurredOn: date
    recordedAt: str


class RecordData(RecordFields):
    # Retain legacy enquiry titles in saved versions, not in new/edit forms.
    title: Name | None = None
    workflowVersion: Literal[1, 2, 3] = 1
    stageDates: dict[Stage, date]
    discarded: bool = False
    discardNote: Text = ""
    discardedOn: date | None = None
    # Archived financial fields remain readable; the current workflow uses receipt confirmation only.
    orderAmountPaise: int | None = Field(default=None, ge=1, le=10**14)
    amountReceivedPaise: int | None = Field(default=None, ge=0, le=10**14)
    paymentReceived: bool = False
    paymentReceivedOn: date | None = None
    paymentDueOn: date | None = None
    paymentNote: Text = ""
    spicChecked: bool = False
    spic: SpicTerms | None = None
    spics: list[SpicTerms] = Field(default_factory=list, max_length=100)
    feedbackReceived: bool = False
    feedbackReceivedOn: date | None = None
    nextFollowUpOn: date | None = None
    followUps: list[FollowUpEntry] = Field(default_factory=list, max_length=2000)
    parts: list[SalePart] = Field(default_factory=list, max_length=100)
    partsPublished: bool = False
    inventoryTracked: bool = False

    @model_validator(mode="before")
    @classmethod
    def read_legacy_workflow(cls, data: object):
        if isinstance(data, dict):
            data = {
                key: value for key, value in data.items() if key not in ("stockUpdated", "stockUpdatedOn")
            }
            if data.get("spic"):
                if data.get("spics"):
                    raise ValueError("SPIC terms cannot use both legacy and multiple-contact formats.")
                data = {**data, "spics": [data["spic"]], "spic": None}
        if (
            isinstance(data, dict)
            and data.get("workflowVersion", 1) in (1, 2)
            and isinstance(data.get("stageDates"), dict)
        ):
            return {
                **data,
                "stageDates": record_stage_dates(data),
            }
        return data

    @model_validator(mode="after")
    def validate_journey(self):
        PartsChange(parts=self.parts)
        reached = [stage for stage in STAGES if stage in self.stageDates]
        expected = STAGES[: STAGES.index(reached[-1]) + 1] if reached else []
        if self.workflowVersion == 1 and "follow_up" not in self.stageDates:
            expected = [s for s in expected if s != "follow_up"]
        if not reached or reached != expected:
            raise ValueError("Stages must form an unbroken journey starting with New lead.")
        dates = [self.stageDates[stage] for stage in reached]
        if dates != sorted(dates) or any(d > today() for d in dates):
            raise ValueError("Reached-stage dates must be chronological and not in the future.")
        if self.discarded:
            if not self.discardNote or self.discardedOn is None:
                raise ValueError("Discarding requires a remark and a discard date.")
            if not dates[-1] <= self.discardedOn <= today():
                raise ValueError("Discard date must be between the last reached stage and today.")
        elif self.discardNote or self.discardedOn is not None:
            raise ValueError("Discard details require a discarded record.")
        ordered = "order_received" in self.stageDates
        if len({spic.contactId for spic in self.spics}) != len(self.spics):
            raise ValueError("Each SPIC contact must appear once in an order.")
        if self.spics and (not self.spicChecked or not ordered):
            raise ValueError("SPIC terms require a checked, confirmed order.")
        for spic in self.spics:
            if spic.paidOn and not self.stageDates["order_received"] <= spic.paidOn <= today():
                raise ValueError("SPIC payment date must be between order confirmation and today.")
        if self.paymentReceived and any(not spic.paid for spic in self.spics):
            raise ValueError("Confirm every SPIC paid before completing payment received.")
        if self.paymentReceived and (not ordered or self.paymentReceivedOn is None):
            raise ValueError("Payment receipt requires Order in hand and a received date.")
        if self.paymentReceivedOn and (
            not ordered
            or self.paymentReceivedOn < self.stageDates["order_received"]
            or self.paymentReceivedOn > today()
        ):
            raise ValueError("Payment date must be between order confirmation and today.")
        if "closed" in self.stageDates:
            if not self.paymentReceived:
                raise ValueError("Closing requires delivery and payment receipt.")
            if self.paymentReceivedOn > self.stageDates["closed"]:
                raise ValueError("Closed date cannot precede payment receipt.")
            if any(spic.paidOn > self.stageDates["closed"] for spic in self.spics):
                raise ValueError("Closed date cannot precede SPIC payment.")
        if self.feedbackReceived:
            if "closed" not in self.stageDates or self.feedbackReceivedOn is None:
                raise ValueError("Feedback receipt requires a closed record and a received date.")
            if not self.stageDates["closed"] <= self.feedbackReceivedOn <= today():
                raise ValueError("Feedback date must be between closure and today.")
        elif self.feedbackReceivedOn is not None:
            raise ValueError("A feedback date requires feedback receipt.")
        return self


class StageChange(Model):
    stage: Stage
    occurredOn: date | None = None
    quotationReference: Annotated[str, StringConstraints(max_length=100)] | None = None
    reason: Text = ""


class PaymentChange(Model):
    received: bool | None = None
    occurredOn: date | None = None
    note: Text | None = None
    reason: Text = ""
    spicPaid: bool | None = None
    spicContactId: Identifier | None = None
    spicPercentage: Annotated[float, Field(gt=0, le=100, allow_inf_nan=False)] | None = None
    spicPayments: list[SpicPayment] | None = Field(default=None, max_length=100)


class FeedbackChange(Model):
    received: bool


T = TypeVar("T")


class Write(Model, Generic[T]):
    writeId: Identifier
    entityId: Identifier
    baseRevision: Identifier | None = None
    data: T


class Prepare(Model):
    entityType: EntityType
    entityId: Identifier | None = None


class Resolution(Model):
    writeId: Identifier
    parents: list[Identifier] = Field(min_length=2, max_length=30)
    selectedRevision: Identifier
    reason: Name


class Revision(Model):
    schemaVersion: Literal[1] = 1
    id: Identifier
    entityId: Identifier
    entityType: EntityType
    parents: list[Identifier] = Field(default_factory=list, max_length=30)
    createdAt: str
    actor: str
    action: str
    reason: str = ""
    fingerprint: str
    data: dict


def record_stage(record: dict) -> str:
    dates = record_stage_dates(record)
    return next(s for s in reversed(STAGES) if s in dates)


def discard_record(record: RecordData, change: DiscardChange) -> RecordData:
    return RecordData.model_validate(
        {**record.model_dump(), "discarded": True, "discardNote": change.reason, "discardedOn": today()}
    )


def stage_change(record: RecordData, change: StageChange) -> RecordData:
    result = record.model_dump()
    current = STAGES.index(record_stage(result))
    target = STAGES.index(change.stage)
    if target > current + 1:
        raise Problem("Mark the next stage only; earlier stages need their actual dates.")
    if target <= current and not change.reason.strip():
        raise Problem("A correction or backtrack requires a reason.")
    if change.stage != "closed" and record.feedbackReceived:
        raise Problem("Undo feedback received before reopening the record.")
    before_order = target < STAGES.index("order_received")
    if before_order and record.paymentReceived:
        raise Problem("Correct the payment before removing order confirmation.")
    if target <= current:
        result["stageDates"] = {s: d for s, d in result["stageDates"].items() if STAGES.index(s) <= target}
    result["stageDates"][change.stage] = change.occurredOn or today()
    if target > current and change.stage == "delivered" and record.paymentReceived:
        result["stageDates"]["closed"] = today()
    if change.quotationReference is not None:
        if change.stage != "follow_up":
            raise Problem("A quotation number can be set during the Follow-up transition.")
        result["quotationReference"] = change.quotationReference
    if before_order:
        result.update(
            paymentReceived=False,
            paymentDueOn=None,
            paymentReceivedOn=None,
            spicChecked=False,
            spic=None,
            spics=[],
        )
    return RecordData.model_validate(result)


def payment_change(record: RecordData, change: PaymentChange) -> RecordData:
    if (change.received is None and change.note is None and change.spicPaid is None
            and change.spicPayments is None):
        raise Problem("Enter payment details or confirm receipt.")
    if change.occurredOn is not None and change.received is not True:
        raise Problem("A receipt date requires Received confirmation.")
    if change.received is not None and "order_received" not in record.stageDates:
        raise Problem("Confirm the order before recording payment.")
    if "closed" in record.stageDates and change.received is False:
        raise Problem("Reopen the record before undoing payment receipt.")
    result = record.model_dump()
    confirmations = change.spicPayments
    if change.spicPaid is not None:
        if confirmations is not None or len(record.spics) != 1:
            raise Problem("Confirm each SPIC contact separately.", 422, "spic_confirmation_invalid")
        spic = record.spics[0]
        if change.spicPaid and (
            change.spicContactId != spic.contactId or change.spicPercentage != spic.percentage
        ):
            raise Problem("The SPIC person or percentage changed. Refresh and confirm the correct payout.",
                          409, "spic_changed")
        confirmations = [
            SpicPayment(contactId=spic.contactId, percentage=spic.percentage, paid=change.spicPaid),
        ]
    if confirmations is not None:
        if len({value.contactId for value in confirmations}) != len(confirmations):
            raise Problem("Confirm each SPIC contact only once.", 422, "spic_confirmation_invalid")
        by_contact = {spic["contactId"]: spic for spic in result["spics"]}
        for value in confirmations:
            spic = by_contact.get(value.contactId)
            if not spic or value.percentage != spic["percentage"]:
                raise Problem("The SPIC contacts or percentages changed. Refresh before confirming payout.",
                              409, "spic_changed")
            if not value.paid and record.paymentReceived and change.received is not False:
                raise Problem("Undo payment received before clearing SPIC paid.", 409, "spic_payment_locked")
            spic.update(paid=value.paid, paidOn=(spic["paidOn"] or today()) if value.paid else None)
    if change.received is True and any(not spic["paid"] for spic in result["spics"]):
        raise Problem("Confirm every SPIC paid before completing payment received.",
                      422, "spic_payment_required")
    if change.note is not None:
        result["paymentNote"] = change.note
    if change.received is not None:
        result["paymentReceived"] = change.received
        result["paymentReceivedOn"] = (
            (change.occurredOn or (record.paymentReceivedOn if record.paymentReceived else None) or today())
            if change.received
            else None
        )
    if change.received is True and record_stage(result) == "delivered":
        result["stageDates"]["closed"] = today()
    return RecordData.model_validate(result)


def feedback_change(record: RecordData, change: FeedbackChange) -> RecordData:
    if "closed" not in record.stageDates:
        raise Problem("Close the sales record before recording feedback.")
    return RecordData.model_validate(
        {
            **record.model_dump(),
            "feedbackReceived": change.received,
            "feedbackReceivedOn": (record.feedbackReceivedOn or today()) if change.received else None,
        }
    )


def add_followup(record: RecordData, entry: FollowUp) -> RecordData:
    if not entry.note.strip():
        raise Problem("Enter a follow-up note.")
    effective = entry.occurredOn or today()
    if effective > today() or effective < record.stageDates["new_lead"]:
        raise Problem("Follow-up date must be between the lead-acquired date and today.")
    result = record.model_dump()
    result["followUps"].append(
        {
            "id": uuid4().hex,
            "note": entry.note,
            "occurredOn": effective,
            "recordedAt": now(),
        }
    )
    result["nextFollowUpOn"] = entry.nextFollowUpOn
    return RecordData.model_validate(result)


EngineerType = Literal["mechanical", "electrical", "both"]
ServiceStage = Literal["lead", "in_progress", "completed"]
ServiceIssue = Literal["breakdown", "preventive_with_spares", "preventive_without_spares"]
ServiceCoverage = Literal["amc", "chargeable", "complimentary"]


class EngineerData(Model):
    name: Name
    phone: Annotated[str, StringConstraints(min_length=1, max_length=80)]
    email: Annotated[str, StringConstraints(max_length=254)] = ""
    engineerType: EngineerType
    active: bool = True


class EngineerSnapshot(Model):
    id: Identifier
    name: Name
    engineerType: EngineerType


class ServiceFields(Model):
    accountId: Identifier
    machineId: Identifier | None = None
    engineerIds: list[Identifier] = Field(default_factory=list)
    issueType: ServiceIssue
    coverage: ServiceCoverage
    issueDescription: Text = ""
    activities: Text = ""
    suggestion: Text = ""
    nextServiceOn: date | None = None
    customerFeedback: Text = ""

    @model_validator(mode="after")
    def distinct_engineers(self):
        if len(set(self.engineerIds)) != len(self.engineerIds):
            raise ValueError("Choose each engineer only once.")
        return self


class ServiceData(ServiceFields):
    status: ServiceStage = "lead"
    startOn: date | None = None
    finishedOn: date | None = None
    completedAt: datetime | None = None
    machineName: Text = ""
    engineers: list[EngineerSnapshot] = Field(default_factory=list)
    fileRoutingLocked: bool = False
    discarded: bool = False
    discardNote: Text = ""

    @model_validator(mode="after")
    def journey(self):
        if self.status != "lead" and (not self.startOn or not self.engineerIds):
            raise ValueError("Starting service requires a start date and at least one engineer.")
        if self.startOn and self.startOn > today():
            raise ValueError("Actual start date cannot be in the future.")
        if self.status == "lead" and self.startOn:
            raise ValueError("A Lead cannot have an actual start date.")
        if self.status == "completed":
            if not self.finishedOn or not self.completedAt or not self.activities:
                raise ValueError("Completing service requires a finish date and activities performed.")
            if not self.startOn <= self.finishedOn <= today():
                raise ValueError("Finish date must be between the start date and today.")
            if self.completedAt.tzinfo is None:
                raise ValueError("Completion timestamp requires a timezone.")
        elif self.finishedOn or self.completedAt:
            raise ValueError("Finish details require a completed service.")
        if self.discarded != bool(self.discardNote):
            raise ValueError("Discarding a service requires a reason.")
        if self.machineId and not self.machineName:
            raise ValueError("A selected machine requires its identifying snapshot.")
        if {row.id for row in self.engineers} != set(self.engineerIds):
            raise ValueError("Engineer snapshots must match the assigned engineers.")
        return self


class ServiceStageChange(Model):
    status: ServiceStage
    startOn: date | None = None
    finishedOn: date | None = None
    reason: Text = ""
    activities: Text | None = None
    suggestion: Text | None = None
    nextServiceOn: date | None = None


class ServicePlanFields(Model):
    accountId: Identifier
    machineId: Identifier | None = None
    nextServiceOn: date
    suggestion: Text = ""


class ServicePlanData(ServicePlanFields):
    machineName: Text = ""
    active: bool = True
    completedOn: date | None = None

    @model_validator(mode="after")
    def completion(self):
        if self.completedOn and (self.active or self.completedOn > today()):
            raise ValueError("A completed plan must be inactive with a completion date no later than today.")
        return self


class ServicePlansCreate(Model):
    accountId: Identifier
    machineId: Identifier | None = None
    dates: list[date] = Field(min_length=1, max_length=31)
    suggestion: Text = ""

    @model_validator(mode="after")
    def distinct_dates(self):
        if len(set(self.dates)) != len(self.dates):
            raise ValueError("Choose each date only once in this batch.")
        return self


class ServicePlanStatusChange(Model):
    status: Literal["scheduled", "completed", "cancelled"]
    reason: Text = ""

    @model_validator(mode="after")
    def cancellation_reason(self):
        if self.status == "cancelled" and not self.reason:
            raise ValueError("Enter a reason to cancel this plan.")
        return self


class ServiceAttachmentData(Model):
    serviceRecordId: Identifier
    accountId: Identifier
    machineId: Identifier | None = None
    storage: Literal["drive", "local"]
    storageIdentity: Name
    rootId: Identifier
    reportsFolderId: Identifier
    accountFolderId: Identifier
    folderId: Identifier
    fileId: Identifier
    originalName: Name
    storedName: Annotated[str, StringConstraints(min_length=1, max_length=500)]
    mimeType: Name
    sizeBytes: int = Field(gt=0, le=20 * 1024 * 1024)
    sha256: Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{64}$")]
    pathAtUpload: Text
    driveUrl: Text = ""
    folderUrl: Text = ""
    uploadedAt: datetime
    uploadedBy: Name
    active: bool = True
    withdrawalReason: Text = ""

    @model_validator(mode="after")
    def file_links(self):
        if self.uploadedAt.tzinfo is None:
            raise ValueError("Upload timestamp requires a timezone.")
        if self.active == bool(self.withdrawalReason):
            raise ValueError("Withdrawing an attachment requires a reason.")
        if self.storage == "drive" and (
            self.driveUrl != f"https://drive.google.com/file/d/{self.fileId}/view"
            or self.folderUrl != f"https://drive.google.com/drive/folders/{self.folderId}"
        ):
            raise ValueError("Invalid managed Drive links.")
        if self.storage == "local" and (self.driveUrl or self.folderUrl):
            raise ValueError("Local files cannot supply Drive links.")
        return self


MODELS = {
    "account": AccountData, "contact": ContactData, "record": RecordData,
    "model": MachineModelData, "sent_part": SentPartData,
    "engineer": EngineerData, "service_record": ServiceData, "service_attachment": ServiceAttachmentData,
    "service_plan": ServicePlanData,
}
