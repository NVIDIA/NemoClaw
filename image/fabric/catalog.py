# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

"""Publish what an agent image provides for Fabric.

The catalog pairs the adapters and workflow targets the image build installed
with their descriptors from Fabric's own adapter catalog package. Each harness
stage declares its adapters, their files, their executables, and the targets it
installs for them in /opt/nemoclaw/adapters.json; Fabric's package supplies the
descriptors, unmodified. An adapter or target Fabric's package does not
publish, such as NemoClaw's test-only adapter, declares the descriptor file its
package installed. Run with the interpreter that has the matching
nemo-fabric-adapter-catalog installed.
"""

import argparse
import json
from pathlib import Path

from nemo_fabric_adapter_catalog import get_adapter_descriptor, get_target_descriptor

ADAPTERS = Path("/opt/nemoclaw/adapters.json")
RUNTIME_MANIFEST = Path("/opt/nemoclaw/runtime.json")
PROVENANCE = [{"source": "nemo-fabric-adapter-catalog"}]


def absolute_path(value):
    """Whether value is an absolute path without parent references."""
    return isinstance(value, str) and value.startswith("/") and ".." not in value.split("/")


def read_adapters(path):
    """Return the adapters a harness stage declared: their files, executables,
    the paths their harness writes beyond the image's default policy, and the
    workflow targets installed for them."""
    if not path.exists():
        raise ValueError(f"{path} must declare the image's adapters")
    try:
        declared = json.loads(path.read_text())
    except json.JSONDecodeError as e:
        raise ValueError(f"{path} contains invalid JSON: {e}") from e
    if not isinstance(declared, dict) or not declared:
        raise ValueError(f"{path} must declare at least one adapter")
    for adapter_id, entry in declared.items():
        if (
            not adapter_id
            or not isinstance(entry, dict)
            or not {"files", "binaries"}
            <= set(entry)
            <= {"files", "binaries", "descriptor", "read_write", "targets"}
        ):
            raise ValueError(f"{path} must give {adapter_id!r} its files and binaries")
        descriptor = entry.get("descriptor")
        if descriptor is not None and not absolute_path(descriptor):
            raise ValueError(f"{path} must give {adapter_id!r} an absolute descriptor path")
        targets = entry.get("targets", {})
        if not isinstance(targets, dict) or not all(
            target_id
            and isinstance(target, dict)
            and set(target) <= {"descriptor"}
            and absolute_path(target.get("descriptor", "/"))
            for target_id, target in targets.items()
        ):
            raise ValueError(
                f"{path} must map {adapter_id!r} target IDs to an optional absolute descriptor path"
            )
        files, binaries = entry["files"], entry["binaries"]
        for paths in (files, entry.get("read_write", [])):
            if not isinstance(paths, list) or not all(
                isinstance(file, str) and file.startswith("/") and ".." not in file.split("/")
                for file in paths
            ):
                raise ValueError(f"{path} must list absolute paths for {adapter_id}")
        if not isinstance(binaries, list) or not all(
            isinstance(binary, str) and binary and "/" not in binary for binary in binaries
        ):
            raise ValueError(f"{path} must list executable names for {adapter_id}")
    return declared


def record(adapter_id, descriptor_path=None):
    """Return an adapter's descriptor: Fabric's, or the file its package installed."""
    if descriptor_path is None:
        return {"descriptor": get_adapter_descriptor(adapter_id), "provenance": PROVENANCE}
    try:
        descriptor = json.loads(Path(descriptor_path).read_text())
    except json.JSONDecodeError as e:
        raise ValueError(f"{descriptor_path} contains invalid JSON: {e}") from e
    if descriptor.get("adapter_id") != adapter_id:
        raise ValueError(f"{descriptor_path} does not describe {adapter_id}")
    return {
        "descriptor": descriptor,
        "provenance": [{"source": "explicit_local", "path": descriptor_path}],
    }


def target_record(adapter_id, target_id, descriptor_path=None):
    """Return a workflow target's descriptor: Fabric's, or the file its package
    installed. The target must belong to the adapter that declares it."""
    if descriptor_path is None:
        descriptor = get_target_descriptor(target_id)
        provenance = PROVENANCE
    else:
        try:
        descriptor = json.loads(Path(descriptor_path).read_text())
    except json.JSONDecodeError as e:
        raise ValueError(f"{descriptor_path} contains invalid JSON: {e}") from e
        provenance = [{"source": "explicit_local", "path": descriptor_path}]
    if descriptor.get("id") != target_id or descriptor.get("adapter_id") != adapter_id:
        raise ValueError(f"{target_id} is not a target of {adapter_id}")
    return {"descriptor": descriptor, "provenance": provenance}


def target_records(adapters):
    """Return the targets each adapter declares, in target ID order."""
    declared = {}
    for adapter_id, entry in adapters.items():
        for target_id, target in entry.get("targets", {}).items():
            if target_id in declared:
                raise ValueError(f"{target_id} is declared by more than one adapter")
            declared[target_id] = (adapter_id, target.get("descriptor"))
    return [
        target_record(adapter_id, target_id, path)
        for target_id, (adapter_id, path) in sorted(declared.items())
    ]


def records(adapters):
    """Return each adapter's descriptor, in ID order.

    adapters maps adapter IDs to their declarations, or is a list of IDs whose
    descriptors all come from Fabric's catalog.
    """
    declared = (
        adapters if isinstance(adapters, dict) else {adapter_id: {} for adapter_id in adapters}
    )
    return [
        record(adapter_id, declared[adapter_id].get("descriptor"))
        for adapter_id in sorted(declared)
    ]


def snapshot(revision, source_sha256, adapter_ids, targets=None):
    """Return the bundled catalog: the listed adapters' descriptors and their targets.

    targets maps adapter IDs to their declarations, as in /opt/nemoclaw/adapters.json;
    without it, the catalog lists no targets.
    """
    return {
        "schema_version": 2,
        "fabric_revision": revision,
        "source_sha256": source_sha256,
        "adapters": records(adapter_ids),
        "targets": target_records(targets or {}),
    }


def installed(revision, source_sha256, *, adapters=ADAPTERS, runtime_manifest=RUNTIME_MANIFEST):
    """Return an image's catalog: its declared adapters and runtime."""
    # Imported here so the bundled snapshot needs only Fabric's catalog package.
    from runtime_metadata import read_runtime

    declared = read_adapters(adapters)
    catalog = snapshot(revision, source_sha256, declared, declared)
    catalog["runtime"] = read_runtime(
        runtime_manifest,
        {adapter_id: entry["binaries"] for adapter_id, entry in declared.items()},
        required=True,
    )
    # A harness that writes outside the defaults, such as Hermes's browser chat
    # opening pseudo-terminals, extends only its own image's default policy.
    for entry in declared.values():
        for path in entry.get("read_write", []):
            filesystem = catalog["runtime"]["policy"].setdefault("filesystem_policy", {})
            writable = filesystem.setdefault("read_write", [])
            if path not in writable:
                writable.append(path)
    files = {adapter_id: entry["files"] for adapter_id, entry in declared.items() if entry["files"]}
    if files:
        catalog["runtime_files"] = files
    return catalog


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--revision")
    parser.add_argument("--source-sha256")
    parser.add_argument("--provenance", type=Path)
    parser.add_argument("--installed", action="store_true")
    parser.add_argument(
        "--adapter", action="append", default=[], help="bundled snapshot: an adapter ID to include"
    )
    parser.add_argument(
        "--target",
        action="append",
        default=[],
        metavar="ADAPTER_ID=TARGET_ID",
        help="bundled snapshot: a workflow target, from Fabric's package, to include",
    )
    parser.add_argument("--adapters", type=Path, default=ADAPTERS)
    parser.add_argument("--runtime-manifest", type=Path, default=RUNTIME_MANIFEST)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.provenance:
        provenance = json.loads(args.provenance.read_text())
        args.revision, args.source_sha256 = (
            provenance["fabric_revision"],
            provenance["source_sha256"],
        )
    if not args.revision or not args.source_sha256:
        parser.error("provide --provenance or both --revision and --source-sha256")
    if args.installed == bool(args.adapter):
        parser.error("provide either --installed or at least one --adapter")
    if args.installed and args.target:
        parser.error("an installed catalog takes its targets from --adapters")
    targets = {}
    for target in args.target:
        adapter_id, _, target_id = target.partition("=")
        if adapter_id not in args.adapter or not target_id:
            parser.error(f"--target {target!r} must name a listed --adapter and a target ID")
        targets.setdefault(adapter_id, {"targets": {}})["targets"][target_id] = {}
    catalog = (
        installed(
            args.revision,
            args.source_sha256,
            adapters=args.adapters,
            runtime_manifest=args.runtime_manifest,
        )
        if args.installed
        else snapshot(args.revision, args.source_sha256, args.adapter, targets)
    )
    encoded = json.dumps(catalog, indent=2, sort_keys=True) + "\n"
    if args.output:
        args.output.write_text(encoded)
    else:
        print(encoded, end="")


if __name__ == "__main__":
    main()
