class MemoryError(Exception):
    status = 400
    code = "invalid_request"


class Unauthorized(MemoryError):
    status = 401
    code = "unauthorized"


class Forbidden(MemoryError):
    status = 403
    code = "forbidden"


class NotFound(MemoryError):
    status = 404
    code = "not_found"


class Conflict(MemoryError):
    status = 409
    code = "conflict"


class Unavailable(MemoryError):
    status = 503
    code = "unavailable"


class SourceIndexBuilding(Unavailable):
    code = "source_index_building"


class SourceRecallBusy(Unavailable):
    code = "source_recall_busy"


class SourceRecallTimeout(Unavailable):
    code = "source_recall_timeout"


class SemanticNotConfigured(Unavailable):
    code = "semantic_not_configured"


class SemanticBusy(Unavailable):
    code = "semantic_busy"


class SemanticTimeout(Unavailable):
    code = "semantic_timeout"


class SemanticNonLocal(Forbidden):
    code = "semantic_nonlocal"


class SemanticOverLimit(MemoryError):
    code = "semantic_over_limit"


class SemanticUnavailable(Unavailable):
    code = "semantic_unavailable"
