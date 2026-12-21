"""Canvas visibility shared by sync, rooms, checkpoints and exports."""

import json


_ELEMENTS = frozenset({"strokes", "notes", "clips", "images", "docRefs", "pageFrames", "spatialLinks", "elements"})
_ANNOTATED = _ELEMENTS | {"layers"}
_DOCUMENTS = {"document", "documents", "workspace", "workspaces"}
_OMIT = object()


class CanvasRuleError(PermissionError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def layer_owner(layer):
    return layer.get("ownerUserId") or layer.get("owner_user_id")


def layer_id(item):
    value = item.get("layerId") or item.get("layer_id")
    return value if isinstance(value, str) else None


def _private_layer(layer):
    return layer.get("visibility") == "private"


def _document_key(value, collection, document_id, versions=None):
    if (collection in _DOCUMENTS or "layers" in value) and isinstance(key := value.get("id"), str):
        return key
    if collection == "layers" and document_id is not None:
        return document_id
    key = value.get("documentId")
    if isinstance(key, str):
        return key
    if collection in _ANNOTATED and versions and isinstance(entity := value.get("id"), str):
        entries = versions.get(collection, {})
        item = entries.get(entity, {}) if isinstance(entries, dict) else None
        if isinstance(item, dict) and isinstance(key := item.get("documentId"), str):
            return key
    return document_id


class CanvasPrivacy:
    """Index private layer IDs and their entities, including redacted tombstones."""

    def __init__(self, documents=(), operations=(), snapshots=()):
        self.private_layers = {}
        self.private_entities = {}
        self._document_layers = {}
        self._document_entities = {}
        self._known_documents = set()
        values = {"documents": list(documents)}, *operations, *snapshots
        for value in values:
            self._collect_layers(value)
        for value in values:
            self._collect_entities(value)

    @property
    def has_private(self):
        return bool(self.private_layers or self.private_entities)

    @property
    def private_owners(self):
        return set(self.private_layers.values()) | set(self.private_entities.values()) | set(
            self._document_layers.values(),
        ) | set(self._document_entities.values())

    @staticmethod
    def _remember(index, key, owner):
        if key in index and index[key] != owner:
            index[key] = ""
        else:
            index[key] = owner

    def _record_layer(self, document_id, key, owner):
        self._remember(self.private_layers, key, owner)
        self._remember(self._document_layers, (document_id, key), owner)

    def _record_entity(self, document_id, collection, key, owner):
        self._remember(self.private_entities, (collection, key), owner)
        self._remember(self._document_entities, (document_id, collection, key), owner)

    def private_layer_owner(self, key, document_id=None):
        if document_id in self._known_documents:
            return self._document_layers.get((document_id, key), self._document_layers.get((None, key)))
        return self.private_layers.get(key)

    def _entity_owner(self, collection, key, document_id):
        if self.private_entities.get((collection, key)) == "" or document_id not in self._known_documents:
            return self._document_entities.get((document_id, collection, key), self.private_entities.get((collection, key)))
        return self._document_entities.get((document_id, collection, key), self._document_entities.get((None, collection, key)))

    def _collect_layers(self, value, collection=None, document_id=None):
        if isinstance(value, list):
            for entry in value:
                self._collect_layers(entry, collection, document_id)
        elif isinstance(value, dict):
            document_id = _document_key(value, collection, document_id)
            if document_id and collection in _DOCUMENTS:
                self._known_documents.add(document_id)
            if _private_layer(value) and (collection == "layers" or "id" in value and "layerId" not in value):
                if isinstance(key := value.get("id"), str):
                    # Empty owner is an inaccessible legacy private layer.
                    self._record_layer(document_id, key, layer_owner(value) or "")
            if isinstance(value.get("collection"), str) and isinstance(value.get("entityId"), str):
                if value["collection"] == "layers" and isinstance(owner := value.get("privateOwnerUserId"), str):
                    self._record_layer(document_id, value["entityId"], owner)
                self._collect_layers(value.get("value"), value["collection"], document_id)
            else:
                for key, entry in value.items():
                    if key != "points":
                        self._collect_layers(entry, key, document_id)

    def _collect_entities(self, value, collection=None, document_id=None, versions=None):
        if isinstance(value, list):
            for entry in value:
                self._collect_entities(entry, collection, document_id, versions)
        elif isinstance(value, dict):
            document_id = _document_key(value, collection, document_id, versions)
            if isinstance(op_collection := value.get("collection"), str) and isinstance(entity := value.get("entityId"), str):
                private = self.private_owner(value, document_id=document_id)
                if private is not None:
                    self._record_entity(document_id, op_collection, entity, private)
                self._collect_entities(value.get("value"), op_collection, document_id, versions)
            else:
                if collection in _ANNOTATED and isinstance(entity := value.get("id"), str):
                    private = self._item_owner(value, collection, document_id)
                    if private is not None:
                        self._record_entity(document_id, collection, entity, private)
                if isinstance(value.get("versions"), dict):
                    versions = value["versions"]
                for key, entry in value.items():
                    if key == "versions" and isinstance(entry, dict):
                        for name, entries in entry.items():
                            if isinstance(entries, dict):
                                for entity, version in entries.items():
                                    if isinstance(version, dict) and isinstance(owner := version.get("privateOwnerUserId"), str):
                                        self._record_entity(version.get("documentId", document_id), name, entity, owner)
                    elif key != "points":
                        self._collect_entities(entry, key, document_id, versions)

    def _item_owner(self, item, collection=None, document_id=None):
        if isinstance(owner := item.get("privateOwnerUserId"), str):
            return owner
        if _private_layer(item):
            return layer_owner(item) or self.private_layer_owner(layer_id(item), document_id) or ""
        key = item.get("id") if collection == "layers" else layer_id(item)
        return self.private_layer_owner(key, document_id) if isinstance(key, str) else None

    def private_owner(self, op, *, document_id=None):
        if isinstance(owner := op.get("privateOwnerUserId"), str):
            return owner
        document_id = op.get("documentId", document_id)
        collection, entity_id = op.get("collection"), op.get("entityId")
        if collection in _ANNOTATED:
            owner = self._entity_owner(collection, entity_id, document_id)
            if owner is not None:
                return owner
        value = op.get("value")
        if isinstance(value, dict):
            owner = self._item_owner(value, collection, document_id)
            if owner is not None:
                return owner
        if collection == "layers":
            return self.private_layer_owner(entity_id, document_id)
        return self.private_layer_owner(layer_id(op), document_id)

    @staticmethod
    def _visible(owner, viewer):
        return owner is None or (viewer(owner) if callable(viewer) else bool(viewer and owner == viewer))

    def filter_op(self, op, viewer):
        if not self._visible(self.private_owner(op), viewer):
            return None
        if not self.has_private:
            return self.filter_snapshot(op, viewer) if op.get("collection") == "documents" else op
        return self._filter(op, viewer)

    def filter_snapshot(self, snapshot, viewer):
        local = self._snapshot_index(snapshot)
        if not local.has_private:
            return snapshot
        value = local._filter(snapshot, viewer)
        return {} if value is _OMIT else value

    def _snapshot_index(self, snapshot):
        local = CanvasPrivacy(snapshots=(snapshot,))
        local.private_layers.update(self.private_layers)
        local.private_entities.update(self.private_entities)
        local._document_layers.update(self._document_layers)
        local._document_entities.update(self._document_entities)
        local._known_documents.update(self._known_documents)
        return local

    def private_items(self, snapshot, owner, *, with_document=False, document_id=None):
        """Yield the private layer and live element values owned by one account."""
        local = self._snapshot_index(snapshot)

        def result(collection, value, document_id):
            return (collection, value, document_id) if with_document else (collection, value)

        def walk(value, collection=None, document_id=None, versions=None):
            if isinstance(value, list):
                for entry in value:
                    yield from walk(entry, collection, document_id, versions)
            elif isinstance(value, dict):
                document_id = _document_key(value, collection, document_id, versions)
                if isinstance(value.get("collection"), str) and isinstance(value.get("entityId"), str):
                    if value.get("action") == "put" and isinstance(value.get("value"), dict):
                        if value["collection"] in _ANNOTATED and local.private_owner(value, document_id=document_id) == owner:
                            filtered = local._filter(value["value"], owner, value["collection"], document_id, versions)
                            if filtered is not _OMIT:
                                yield result(value["collection"], filtered, document_id)
                        else:
                            yield from walk(value["value"], value["collection"], document_id, versions)
                    return
                if collection in _ANNOTATED and isinstance(entity := value.get("id"), str) and (
                    local._item_owner(value, collection, document_id) == owner
                    or local._entity_owner(collection, entity, document_id) == owner
                ):
                    filtered = local._filter(value, owner, collection, document_id, versions)
                    if filtered is not _OMIT:
                        yield result(collection, filtered, document_id)
                if isinstance(value.get("versions"), dict):
                    versions = value["versions"]
                for key, entry in value.items():
                    if key not in {"points", "versions"}:
                        yield from walk(entry, key, document_id, versions)

        return walk(snapshot, document_id=document_id)

    def _filter(self, value, viewer, collection=None, document_id=None, versions=None):
        if isinstance(value, list):
            return [item for entry in value if (item := self._filter(entry, viewer, collection, document_id, versions)) is not _OMIT]
        if not isinstance(value, dict):
            return value
        document_id = _document_key(value, collection, document_id, versions)
        if isinstance(value.get("collection"), str) and isinstance(value.get("entityId"), str):
            if not self._visible(self.private_owner(value, document_id=document_id), viewer):
                return _OMIT
            collection = value["collection"]
        else:
            if not self._visible(self._item_owner(value, collection, document_id), viewer):
                return _OMIT
            if collection in _ANNOTATED and isinstance(entity := value.get("id"), str) and not self._visible(
                self._entity_owner(collection, entity, document_id), viewer,
            ):
                return _OMIT
        if isinstance(value.get("versions"), dict):
            versions = value["versions"]
        result = {}
        for key, entry in value.items():
            if key == "versions" and isinstance(entry, dict):
                result[key] = {
                    name: {entity: version for entity, version in entries.items() if self._visible(
                        self._entity_owner(name, entity, version.get("documentId", document_id)) if isinstance(version, dict) else None,
                        viewer,
                    )} if isinstance(entries, dict) else entries
                    for name, entries in entry.items()
                }
            elif key in {"activeLayerId", "selectedLayerId"} and isinstance(entry, str) and not self._visible(
                self.private_layer_owner(entry, document_id), viewer,
            ):
                continue
            elif key == "points":
                result[key] = entry
            elif (item := self._filter(entry, viewer, collection if key == "value" else key, document_id, versions)) is not _OMIT:
                result[key] = item
        return result


def canvas_privacy(db, run, owner, workspace_id=None, *, documents=None):
    """Read private markers from durable operations and current layer metadata."""
    if documents is None:
        documents = db.read_workspace_documents(run, owner, workspace_id, postgres=db.postgres)
    privacy = CanvasPrivacy(documents)
    if not privacy.has_private:
        if workspace_id:
            document_ids, args = db._ids({workspace_id, *(document["id"] for document in documents)})
            hint = run(f"SELECT 1 FROM workspace_private_canvas WHERE owner = ? AND document_id IN ({document_ids}) LIMIT 1",
                       (owner, args)).fetchone()
        else:
            hint = run("SELECT 1 FROM workspace_private_canvas WHERE owner = ? LIMIT 1", (owner,)).fetchone()
        if not hint:
            return privacy
    where, params = "owner = ?", (owner,)
    if workspace_id:
        scope, scope_params = db._workspace_operation_filter(owner, workspace_id)
        where, params = f"({where} AND {scope}) OR (ops_namespace = 'shared' AND namespace_id = ?)", (
            *params, *scope_params, workspace_id,
        )
    rows = run(
        f"SELECT payload FROM operations WHERE ({where}) AND "
        "(payload LIKE ? OR (payload LIKE ? AND payload LIKE ?)) ORDER BY cursor",
        (*params, '%"privateOwnerUserId"%', '%"visibility"%', '%"private"%'),
    )
    return CanvasPrivacy(documents, (json.loads(row["payload"]) for row in rows))


def canvas_authorship(db, run, owner, workspace_id, operations):
    """Restore snapshot authors from legacy log columns for governed readers."""
    operations = list(operations)
    legacy = {op["opId"] for op in operations if op["collection"] in _ELEMENTS
              and not (op.get("authorUserId") and op.get("authorName"))}
    if not legacy:
        return operations
    identifiers, args = db._ids(legacy)
    rows = run(f"""SELECT op_id, owner, author_user_id, author_name FROM operations
                   WHERE op_id IN ({identifiers}) AND (owner = ? OR (ops_namespace = 'shared' AND namespace_id = ?))
                   ORDER BY cursor""", (args, owner, workspace_id))
    authors = {row["op_id"]: (row["author_user_id"] or row["owner"], row["author_name"]) for row in rows}
    for index, op in enumerate(operations):
        if op["collection"] not in _ELEMENTS or op["opId"] not in legacy:
            continue
        author, nickname = authors.get(op["opId"], (owner, None))
        author = op.get("authorUserId") or author
        nickname = nickname or author
        op = {**op, "authorUserId": author, "authorName": nickname}
        if isinstance(value := op.get("value"), dict):
            original = value.get("authorUserId") or author
            op["value"] = {**value, "authorUserId": original,
                           "authorName": value.get("authorName") or (nickname if original == author else original)}
        operations[index] = op
    return operations


def document_layers(document):
    layers = (document or {}).get("layers")
    if not isinstance(layers, list):
        return []
    return [layer for layer in layers if isinstance(layer, dict) and isinstance(layer.get("id"), str)]


def owner_layer(layers, target, owner):
    layer = next((layer for layer in layers if layer["id"] == target), None)
    return target is None or layer is None or (not _private_layer(layer) and (layer_owner(layer) or owner) == owner)


def collaborator_layer(actor, name):
    return {"id": f"collab:{actor}", "name": f"{name}'s collaboration layer", "visibility": "shared", "ownerUserId": actor}


def merge_document_layers(value, previous, actor, owner, protect):
    """Apply a document update from a viewer's filtered layer list."""
    prior = {layer["id"]: layer for layer in document_layers(previous)}
    if "layers" not in value:
        return {**value, "layers": list(prior.values())} if prior else value
    layers = document_layers(value)
    if not isinstance(value["layers"], list) or len(layers) != len(value["layers"]) or len({layer["id"] for layer in layers}) != len(layers):
        raise CanvasRuleError("INVALID_LAYER", "Expected uniquely identified canvas layers")
    result = []
    for layer in layers:
        key = layer["id"]
        old = prior.pop(key, None)
        visibility = layer.get("visibility", "shared")
        if visibility not in ("shared", "private"):
            raise CanvasRuleError("INVALID_LAYER", "Invalid canvas layer visibility")
        if old is not None and _private_layer(old):
            if layer_owner(old) != actor:
                raise CanvasRuleError("PRIVATE_LAYER_FORBIDDEN", "Private layers belong to their author")
            if visibility != "private":
                raise CanvasRuleError("PRIVATE_LAYER_FORBIDDEN", "Private layers cannot be published with a document update")
        claimed = layer_owner(layer)
        if old is not None and not _private_layer(old) and visibility == "private":
            raise CanvasRuleError("PRIVATE_LAYER_FORBIDDEN", "Create a separate private layer for private drafts")
        if old is None and (visibility == "private" or key.startswith("collab:")):
            if not actor or claimed not in {None, actor} or (key.startswith("collab:") and key != f"collab:{actor}"):
                raise CanvasRuleError("PRIVATE_LAYER_FORBIDDEN", "New layers must belong to their author")
        if old is not None and protect and actor != owner and owner_layer([old], key, owner) and layer != old:
            # Clients do not have to repeat fields added by the server.
            if {**old, **layer} != old:
                raise CanvasRuleError("OWNER_LAYER_PROTECTED", "The workspace owner's layer is protected")
            layer = old
        if visibility == "private":
            layer = {**layer, "visibility": visibility, "ownerUserId": actor}
        elif old is None and actor and (protect or "ownerUserId" in layer or "visibility" in layer):
            layer = {**layer, "visibility": visibility, "ownerUserId": actor}
        elif old is not None and layer_owner(old):
            layer = {**layer, "ownerUserId": layer_owner(old)}
        result.append(layer)
    for key, old in prior.items():
        # A partial document update cannot orphan private ink or implicitly remove protected layers.
        if _private_layer(old) or (protect and actor != owner and owner_layer([old], key, owner)):
            result.append(old)
    return {**value, "layers": result}
