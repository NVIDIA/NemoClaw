// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";

export function stagePipSecurityFixture({
  imageName,
  nativeSecurityDebs,
  pythonShim,
  tmp,
}: {
  imageName: string;
  nativeSecurityDebs: string;
  pythonShim: string;
  tmp: string;
}): { pipVersionFile: string; pipSeed: string; systemPythonShim: string } {
  const pipVersionFile = path.join(tmp, "pip-installed-version");
  const pipSeed = path.join(tmp, "pip-seed-probe");
  if (imageName !== "Hermes") {
    return { pipVersionFile, pipSeed, systemPythonShim: pythonShim };
  }
  const pipPythonShim = path.join(tmp, "usr-bin", "pip-probe-python3");
  fs.mkdirSync(path.dirname(pipPythonShim), { recursive: true });
  // Model installed and seeded pip independently. Package payload tests and
  // image builds execute the real wheel and venv; this fixture checks wiring.
  fs.writeFileSync(
    pipPythonShim,
    [
      "#!/usr/bin/env python3",
      "from pathlib import Path",
      "import os, shutil, sys",
      `installed_version = Path(${JSON.stringify(pipVersionFile)})`,
      `seed = Path(${JSON.stringify(pipSeed)})`,
      `parser_shim = ${JSON.stringify(pythonShim)}`,
      `probe = "from importlib.metadata import version; assert version('pip') == '26.2.2'"`,
      "if sys.argv[1:] == ['-I', '-c', probe]:",
      "    version_file = seed / 'pip-version' if Path(__file__).parent == seed / 'bin' else installed_version",
      "    raise SystemExit(0 if version_file.read_text() == '26.2.2' else 1)",
      "if sys.argv[1:] == ['-m', 'venv', str(seed)]:",
      "    (seed / 'bin').mkdir(parents=True)",
      "    (seed / 'pip-version').write_text(installed_version.read_text())",
      "    shutil.copyfile(__file__, seed / 'bin' / 'python')",
      "    (seed / 'bin' / 'python').chmod(0o755)",
      "    raise SystemExit(0)",
      "os.execv(parser_shim, [parser_shim, *sys.argv[1:]])",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(nativeSecurityDebs, "python3-pip.deb"), "fixed pip");
  fs.writeFileSync(path.join(nativeSecurityDebs, "python3-pip-whl.deb"), "fixed pip seed");
  return { pipVersionFile, pipSeed, systemPythonShim: pipPythonShim };
}
