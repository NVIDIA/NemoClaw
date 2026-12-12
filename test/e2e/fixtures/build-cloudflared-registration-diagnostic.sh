#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# Temporary issue #15276 diagnostic. Remove after the provisioning cause is
# observed and repaired. The only upstream source changes write metadata to fd 3.
set -euo pipefail
diagnostic_root="$1"
archive="${diagnostic_root}/source.tar.gz"
curl --disable --silent --show-error --fail --location \
  --proto '=https' --proto-redir '=https' --max-time 30 \
  https://codeload.github.com/cloudflare/cloudflared/tar.gz/refs/tags/2026.6.1 \
  --output "${archive}"
printf '%s  %s\n' c3619a29cc529a5bc43ba99e1b298483ac0b8d8c412f69575c089a6bd4a7867d "${archive}" | sha256sum -c -
tar -xzf "${archive}" -C "${diagnostic_root}"
source_root="${diagnostic_root}/cloudflared-2026.6.1"
python3 - "${source_root}/cmd/cloudflared/tunnel/quick_tunnel.go" <<'PY'
import hashlib
from pathlib import Path
import sys

source = Path(sys.argv[1])
original = source.read_text()
assert hashlib.sha256(original.encode()).hexdigest() == "a16dc541698b5e43407c63082a4284f673b1888d38e5930fc0055202dd1efcdd"
patched = original.replace('"net/http"', '"net/http"\n\t"os"', 1)
patched = patched.replace(
    '\tdefer func() { _ = resp.Body.Close() }()',
    '''\tdefer func() { _ = resp.Body.Close() }()
\tdiagnostic := struct {
\t\tStatus int `json:"status"`
\t\tJSONValid bool `json:"jsonValid"`
\t\tSuccess bool `json:"success"`
\t\tIDPresent bool `json:"idPresent"`
\t\tErrorCodes []int `json:"errorCodes"`
\t}{Status: resp.StatusCode, ErrorCodes: []int{}}
\treported := false
\treport := func() {
\t\tif !reported {
\t\t\treported = true
\t\t\t_ = json.NewEncoder(os.NewFile(3, "registration-diagnostic")).Encode(diagnostic)
\t\t}
\t}
\tdefer report()''',
    1,
)
patched = patched.replace(
    '\ttunnelID, err := uuid.Parse(data.Result.ID)',
    '''\tdiagnostic.JSONValid = true
\tdiagnostic.Success = data.Success
\tdiagnostic.IDPresent = data.Result.ID != ""
\tfor i, serviceError := range data.Errors {
\t\tif i == 8 { break }
\t\tif serviceError.Code >= 0 && serviceError.Code <= 999999 {
\t\t\tdiagnostic.ErrorCodes = append(diagnostic.ErrorCodes, serviceError.Code)
\t\t}
\t}
\treport()

\ttunnelID, err := uuid.Parse(data.Result.ID)''',
    1,
)
assert patched != original
source.write_text(patched)
PY
cd "${source_root}"
# Match the reviewed .deb's toolchain, target, CGO setting and user agent.
# Use vendored dependencies. Go authenticates its downloaded toolchain through
# the checksum database. No extra provisioning request or response proxy exists.
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GOAMD64=v1 \
  GOEXPERIMENT=noboringcrypto GOTOOLCHAIN=go1.26.4 \
  go build -mod=vendor -buildvcs=false \
  -ldflags='-X main.Version=2026.6.1 -X "main.BuildTime=2026-06-18-14:33 UTC"' \
  -o "${diagnostic_root}/cloudflared" ./cmd/cloudflared
