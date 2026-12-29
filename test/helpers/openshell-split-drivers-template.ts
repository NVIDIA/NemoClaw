// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";

/** Reconstruct the bundled-driver download flow for historical trust regression fixtures. */
export function bundledDriverInstallerTemplate(source: string): string {
  const selectedVersion = source.match(/^MIN_VERSION="([0-9.]+)"$/m)?.[1];
  assert.ok(selectedVersion, "current installer version");
  const start = source.indexOf("select_sha_cmd() {");
  const end = source.indexOf("install_macos_homebrew_formula() {", start);
  assert.ok(start >= 0 && end > start, "split driver download helper boundaries");
  const helpers = source.slice(start, end);
  const select = helpers.slice(0, helpers.indexOf("# Keep the upstream filenames intact"));
  const curlStart = helpers.indexOf("download_with_curl() {");
  const downloadStart = helpers.indexOf("download_and_extract_openshell_assets() {");
  const curl = helpers
    .slice(curlStart, downloadStart)
    .replace(
      '$(openshell_asset_release "$name")/$(openshell_asset_upstream_name "$name")',
      "${RELEASE_TAG}/$name",
    );
  let body = helpers
    .slice(
      helpers.indexOf('  info "Downloading OpenShell', downloadStart),
      helpers.lastIndexOf("\n}"),
    )
    .split("\n")
    .map((line) => (line.startsWith("  ") ? line.slice(2) : line))
    .join("\n");
  body = body.replace(
    '    download_dir="$tmpdir"\n    if [ "$name" = "openshell-driver-checksums-sha256.txt" ]; then\n      download_dir="$tmpdir/drivers"\n      mkdir -p "$download_dir"\n    fi\n',
    "",
  );
  body = body.replace(
    '    if [ "$name" = "openshell-driver-checksums-sha256.txt" ]; then\n      mv "$download_dir/openshell-checksums-sha256.txt" "$tmpdir/$name"\n    fi\n',
    "",
  );
  body = body.replace(
    'gh release download "$(openshell_asset_release "$name")"',
    'gh release download "$RELEASE_TAG"',
  );
  body = body.replace(
    '--pattern "$(openshell_asset_upstream_name "$name")" --dir "$download_dir"',
    '--pattern "$name" --dir "$tmpdir"',
  );
  body = body.replace(
    "    download_with_curl\n",
    '    rm -f "$tmpdir"/*\n    download_with_curl\n',
  );
  body = body.replace(
    '    openshell-driver-*) checksum_file="openshell-driver-checksums-sha256.txt" ;;\n',
    "",
  );
  body = body.replace(
    '$(openshell_pinned_sha256 "$(openshell_asset_release "$asset_name")" "$asset_name")',
    '$(openshell_pinned_sha256 "$RELEASE_TAG" "$asset_name")',
  );
  source = source.slice(0, start) + source.slice(end);
  source = source.replace(
    "\ndownload_and_extract_openshell_assets\n",
    "\n" + select + curl + body + "\n",
  );
  const macStart = source.indexOf("  # The core formula no longer includes compute drivers.");
  const macEnd = source.indexOf(
    '  require_openshell_messaging_features "$openshell_bin"',
    macStart,
  );
  assert.ok(macStart >= 0 && macEnd > macStart, "Homebrew split driver boundaries");
  source = source.slice(0, macStart) + source.slice(macEnd);
  const versionStart = source.indexOf("  # Core 0.1.13 moved the compute drivers");
  const versionEnd = source.indexOf(
    '  [ -n "$openshell_version" ] && [ -n "$component_version" ]',
    versionStart,
  );
  assert.ok(versionStart >= 0 && versionEnd > versionStart, "split driver version boundaries");
  source = source.slice(0, versionStart) + source.slice(versionEnd);
  return source
    .replace(
      'declare -a CHECKSUM_FILES=("openshell-checksums-sha256.txt" "openshell-driver-checksums-sha256.txt")',
      'declare -a CHECKSUM_FILES=("openshell-checksums-sha256.txt")',
    )
    .replace(/^    v0\.1\.(?:13|14):[^\n]+\)\n      printf [^\n]+\n      ;;\n/gm, "")
    .replace(/    # OpenShell v0\.1\.(?:13|14) standalone sandbox binaries\.\n[^]*?      ;;\n/g, "")
    .replaceAll("0.1.12 | 0.1.13 | 0.1.14)", "0.1.12)")
    .replaceAll("v0.1.12:", `v${selectedVersion}:`);
}
