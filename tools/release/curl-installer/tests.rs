// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Tests for `install.sh`, run as `curl -fsSL URL | sh` runs it: the script
//! arrives on standard input. Compile with rustc; no crates. From the
//! repository root:
//!
//! ```sh
//! rustc --edition=2021 -D warnings --test tools/release/curl-installer/tests.rs -o target/curl-installer-tests
//! target/curl-installer-tests
//! ```
//!
//! Each test serves stand-in releases over local HTTP through
//! `NEMOCLAW_RELEASE_URL`, with a stand-in `nemoclaw` that records the
//! commands it runs, and puts stand-ins for `uname`, `getconf`, and `sysctl`
//! first on `PATH` where a test needs another host. `stamp.sh` prepares the
//! copy that release staging attaches.
//!
//! The ignored test installs a real bundle: set `NEMOCLAW_TEST_BUNDLE` to an
//! extracted bundle's `dist/PLATFORM` directory for this host's platform.

use std::{
    collections::HashMap,
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

const SCRIPT: &str = include_str!("install.sh");
const PLATFORMS: [&str; 3] = ["linux_amd64", "linux_arm64", "darwin_arm64"];

enum Route {
    File(Vec<u8>),
    Redirect(String),
}

/// A local HTTP server for stand-in releases, laid out as GitHub serves them
/// under `https://github.com/NVIDIA/NemoClaw/releases`.
struct Server {
    port: u16,
    routes: Arc<Mutex<HashMap<String, Route>>>,
    requests: Arc<Mutex<Vec<String>>>,
}

impl Server {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let routes = Arc::new(Mutex::new(HashMap::new()));
        let requests = Arc::new(Mutex::new(Vec::new()));
        let (shared_routes, shared_requests) = (routes.clone(), requests.clone());
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let (routes, requests) = (shared_routes.clone(), shared_requests.clone());
                thread::spawn(move || serve(stream, &routes, &requests));
            }
        });
        Self {
            port,
            routes,
            requests,
        }
    }

    fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    fn route(&self, path: &str, route: Route) {
        self.routes.lock().unwrap().insert(path.to_owned(), route);
    }

    fn requests(&self) -> Vec<String> {
        self.requests.lock().unwrap().clone()
    }
}

fn serve(
    mut stream: TcpStream,
    routes: &Mutex<HashMap<String, Route>>,
    requests: &Mutex<Vec<String>>,
) {
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut request = String::new();
    if reader.read_line(&mut request).unwrap_or(0) == 0 {
        return;
    }
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header).unwrap_or(0) == 0 || header == "\r\n" {
            break;
        }
    }
    let mut parts = request.split_whitespace();
    let method = parts.next().unwrap_or_default().to_owned();
    let path = parts.next().unwrap_or_default().to_owned();
    requests.lock().unwrap().push(path.clone());
    let routes = routes.lock().unwrap();
    let (status, headers, body): (&str, String, &[u8]) = match routes.get(&path) {
        Some(Route::File(body)) => ("200 OK", String::new(), body),
        Some(Route::Redirect(location)) => ("302 Found", format!("Location: {location}\r\n"), b""),
        None => ("404 Not Found", String::new(), b""),
    };
    let head = format!(
        "HTTP/1.1 {status}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    if method != "HEAD" {
        let _ = stream.write_all(body);
    }
}

static NEXT: AtomicUsize = AtomicUsize::new(0);

/// A home directory, a directory of stand-in tools, and a release server.
struct Fixture {
    root: PathBuf,
    home: PathBuf,
    tools: PathBuf,
    server: Server,
    script: String,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn write_executable(path: &Path, contents: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, contents).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

/// Pack `contents/dist` into the gzipped tar `archive`, as releases do.
fn pack(contents: &Path, archive: &Path) {
    let status = Command::new("tar")
        .env("COPYFILE_DISABLE", "1")
        .arg("-czf")
        .arg(archive)
        .arg("-C")
        .arg(contents)
        .arg("dist")
        .status()
        .unwrap();
    assert!(status.success(), "packing {}", archive.display());
}

fn sha256(path: &Path) -> String {
    let output = Command::new("sh")
        .args([
            "-c",
            "if command -v sha256sum >/dev/null; then sha256sum \"$1\"; else shasum -a 256 \"$1\"; fi",
            "sh",
        ])
        .arg(path)
        .output()
        .unwrap();
    assert!(output.status.success(), "hashing {}", path.display());
    String::from_utf8(output.stdout).unwrap()[..64].to_owned()
}

/// The stand-in CLI: it reports `version` and records each other command,
/// with whether standard input was a terminal, in `$HOME/nemoclaw.log`.
/// Like the real CLI, `onboard` refuses to replace an existing
/// `deployment.yaml`, and on success suggests a bare `nemoclaw` command.
fn stand_in_cli(version: &str) -> String {
    format!(
        r#"#!/bin/sh
if [ "$1" = --version ]; then
  echo "nemoclaw {version}"
  exit 0
fi
if [ -t 0 ]; then input=terminal; else input=other; fi
echo "{version} $* stdin=$input cwd=$(pwd)" >> "$HOME/nemoclaw.log"
if [ "$1" = onboard ] && [ -e deployment.yaml ]; then
  echo "output already exists; choose a new path with --output" >&2
  exit 1
fi
if [ -n "${{NEMOCLAW_TEST_WRITE_DEPLOYMENT:-}}" ]; then
  printf 'saved\n' > deployment.yaml
fi
status=${{NEMOCLAW_TEST_ONBOARD_EXIT:-0}}
[ "$status" -ne 0 ] || echo "{ONBOARDED}"
exit "$status"
"#
    )
}

/// What the stand-in CLI prints when onboarding succeeds.
const ONBOARDED: &str = "Onboarded. Next, run: nemoclaw apply deployment.yaml";

impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!(
            "curl-installer-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        // The physical path, which `pwd` reports where macOS links /var.
        let root = fs::canonicalize(root).unwrap();
        let home = root.join("home");
        let tools = root.join("tools");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&tools).unwrap();
        Self {
            root,
            home,
            tools,
            server: Server::start(),
            script: SCRIPT.to_owned(),
        }
    }

    /// Publish `tag` with an archive for each platform whose CLI reports
    /// `version`.
    fn release_reporting(&self, tag: &str, version: &str) {
        let mut sums = String::new();
        for (asset, archive) in self.archives(tag, version, "") {
            sums.push_str(&format!("{}  {asset}\n", sha256(&archive)));
            self.publish(tag, &asset, &archive);
        }
        fs::write(self.release_dir(tag).join("SHA256SUMS"), &sums).unwrap();
        self.server.route(
            &format!("/download/{tag}/SHA256SUMS"),
            Route::File(sums.into_bytes()),
        );
    }

    /// Where `tag`'s archives and `SHA256SUMS` are, as staging packs them.
    fn release_dir(&self, tag: &str) -> PathBuf {
        self.root.join("releases").join(tag)
    }

    /// Stamp the installer for `tag` as release staging does, and use the copy
    /// it attaches. Returns the release's `SHA256SUMS` afterwards.
    fn stamp(&mut self, tag: &str) -> String {
        let stamp = Path::new(file!()).with_file_name("stamp.sh");
        let output = Command::new("bash")
            .arg(stamp)
            .arg(tag)
            .arg(self.release_dir(tag))
            .output()
            .unwrap();
        assert!(output.status.success(), "stamping: {}", text(&output));
        let stamped = self.release_dir(tag).join("nemoclaw-install.sh");
        self.script = fs::read_to_string(&stamped).unwrap();
        fs::read_to_string(self.release_dir(tag).join("SHA256SUMS")).unwrap()
    }

    /// Pack an archive of `tag` for each platform, whose stand-in CLI reports
    /// `version` and whose bundle holds `extra` in a file when it's not empty.
    fn archives(&self, tag: &str, version: &str, extra: &str) -> Vec<(String, PathBuf)> {
        let work = self.root.join("releases").join(format!("{tag}{extra}"));
        PLATFORMS
            .iter()
            .map(|platform| {
                let bundle = work.join(platform).join("dist").join(platform);
                write_executable(&bundle.join("bin/nemoclaw"), &stand_in_cli(version));
                fs::write(bundle.join("manifest.json"), "{}\n").unwrap();
                if !extra.is_empty() {
                    fs::write(bundle.join("extra"), extra).unwrap();
                }
                let asset = format!("nemoclaw-{tag}-{platform}.tar.gz");
                let archive = work.join(&asset);
                pack(&work.join(platform), &archive);
                (asset, archive)
            })
            .collect()
    }

    fn publish(&self, tag: &str, asset: &str, archive: &Path) {
        self.server.route(
            &format!("/download/{tag}/{asset}"),
            Route::File(fs::read(archive).unwrap()),
        );
    }

    fn release(&self, tag: &str) {
        self.release_reporting(tag, tag.trim_start_matches('v'));
    }

    fn latest(&self, tag: &str) {
        let tag_page = format!("/tag/{tag}");
        self.server.route(
            "/latest",
            Route::Redirect(format!("{}{tag_page}", self.server.url())),
        );
        self.server
            .route(&tag_page, Route::File(b"<html></html>".to_vec()));
    }

    /// Replace a published file, as a corrupted download or replaced asset would.
    fn replace(&self, path: &str, contents: &[u8]) {
        self.server.route(path, Route::File(contents.to_vec()));
    }

    fn tool(&self, name: &str, contents: &str) {
        write_executable(&self.tools.join(name), contents);
    }

    fn host(&self, os: &str, arch: &str) {
        self.tool(
            "uname",
            &format!("#!/bin/sh\ncase \"$1\" in -s) echo {os} ;; -m) echo {arch} ;; esac\n"),
        );
    }

    fn path(&self) -> String {
        format!("{}:/usr/bin:/bin:/usr/sbin:/sbin", self.tools.display())
    }

    fn command(&self, program: &str) -> Command {
        let mut command = Command::new(program);
        command
            .env_clear()
            .env("HOME", &self.home)
            .env("PATH", self.path())
            .env("SHELL", "/bin/bash")
            .env("TMPDIR", &self.root)
            .env("NEMOCLAW_RELEASE_URL", self.server.url())
            .current_dir(&self.home);
        command
    }

    /// Run the installer as `curl ... | sh -s -- ARGS` runs it, without a terminal.
    fn install(&self, args: &[&str]) -> Output {
        self.install_with(args, &[])
    }

    fn install_with(&self, args: &[&str], env: &[(&str, &str)]) -> Output {
        let mut command = self.piped(args);
        command.envs(env.iter().copied());
        self.finish(command)
    }

    /// The installer as `curl ... | sh -s -- ARGS` runs it, without a terminal.
    fn piped(&self, args: &[&str]) -> Command {
        // The usual umask, whatever the test runner's is.
        let mut command = self.command("sh");
        command
            .args(["-c", "umask 022 && exec sh -s -- \"$@\"", "sh"])
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        command
    }

    /// Feed `command` the script on standard input and wait for it.
    fn finish(&self, mut command: Command) -> Output {
        let mut child = command.spawn().unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(self.script.as_bytes())
            .unwrap();
        child.wait_with_output().unwrap()
    }

    /// Run the installer piped from `cat`, as `curl` pipes it, inside a
    /// terminal that `script` provides.
    fn install_in_terminal(&self, args: &[&str]) -> Output {
        self.terminal(args).stdin(Stdio::null()).output().unwrap()
    }

    /// `script`, running the installer piped from `cat`, as `curl` pipes it,
    /// in a terminal that `script` provides.
    fn terminal(&self, args: &[&str]) -> Command {
        let script = self.root.join("install.sh");
        fs::write(&script, &self.script).unwrap();
        // `script` gives the terminal no size when its own input isn't one.
        let line = format!(
            "stty rows 40 cols 120; cat '{}' | sh -s -- {}",
            script.display(),
            args.join(" ")
        );
        let mut command = self.command("script");
        if cfg!(target_os = "macos") {
            command.args(["-q", "/dev/null", "sh", "-c", &line]);
        } else {
            command.args(["-q", "-e", "-c", &line, "/dev/null"]);
        }
        command
    }

    /// Run the installer in a terminal, type `keys` once its output shows
    /// `ready`, and report whether the output then shows `expected`. Esc
    /// closes whatever is still running.
    fn type_in_terminal(&self, ready: &str, keys: &[u8], expected: &str) -> (bool, String) {
        let mut child = self
            .terminal(&[])
            // command() calls env_clear(), stripping CI; settled frames keep
            // labels contiguous in raw PTY output instead of animating glyph-by-glyph.
            .env("REDUCED_MOTION", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut input = child.stdin.take().unwrap();
        let screen = Arc::new(Mutex::new(Vec::new()));
        let (mut stdout, shared) = (child.stdout.take().unwrap(), screen.clone());
        thread::spawn(move || {
            let mut buffer = [0; 4096];
            while let Ok(read) = stdout.read(&mut buffer) {
                if read == 0 {
                    break;
                }
                shared.lock().unwrap().extend_from_slice(&buffer[..read]);
            }
        });
        let shows = |text: &str| String::from_utf8_lossy(&screen.lock().unwrap()).contains(text);
        // Answer each cursor position query as a terminal would, until the
        // output shows `text` or the installer exits.
        let mut answered = 0;
        let mut wait_for = |text: &str, input: &mut dyn Write| {
            let deadline = Instant::now() + Duration::from_secs(120);
            while !shows(text) && Instant::now() < deadline && child.try_wait().unwrap().is_none() {
                let queries = String::from_utf8_lossy(&screen.lock().unwrap())
                    .matches("\x1b[6n")
                    .count();
                for _ in answered..queries {
                    let _ = input.write_all(b"\x1b[1;1R");
                }
                answered = queries;
                thread::sleep(Duration::from_millis(50));
            }
            shows(text)
        };
        let mut seen = false;
        if wait_for(ready, &mut input) {
            thread::sleep(Duration::from_millis(500));
            input.write_all(keys).unwrap();
            seen = wait_for(expected, &mut input);
        }
        drop(wait_for);
        for _ in 0..3 {
            let _ = input.write_all(b"\x1b");
            thread::sleep(Duration::from_millis(500));
        }
        let _ = child.kill();
        let _ = child.wait();
        let output = String::from_utf8_lossy(&screen.lock().unwrap()).into_owned();
        (seen, output)
    }

    fn prefix(&self) -> PathBuf {
        self.home.join(".local/opt/nemoclaw")
    }

    fn profile(&self) -> PathBuf {
        if cfg!(target_os = "macos") {
            self.home.join(".bash_profile")
        } else {
            self.home.join(".bashrc")
        }
    }

    /// What `command` prints in a new bash shell that reads the profile, with
    /// `path` as the PATH the shell starts with.
    fn new_shell(&self, path: &str, command: &str) -> Output {
        let line = format!(". '{}' 2>/dev/null; {command}", self.profile().display());
        let mut shell = self.command("bash");
        shell.env("PATH", path).args(["--norc", "-c", &line]);
        shell.output().unwrap()
    }

    fn cli_log(&self) -> String {
        fs::read_to_string(self.home.join("nemoclaw.log")).unwrap_or_default()
    }
}

fn text(output: &Output) -> String {
    format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    )
}

fn assert_success(output: &Output) {
    assert!(
        output.status.success(),
        "the installer failed:\n{}",
        text(output)
    );
}

fn assert_failure(output: &Output) {
    assert!(
        !output.status.success(),
        "the installer succeeded:\n{}",
        text(output)
    );
}

fn version_of(cli: &Path) -> String {
    let output = Command::new(cli).arg("--version").output().unwrap();
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

fn nothing_installed(fixture: &Fixture) -> bool {
    let entries = fs::read_dir(fixture.prefix())
        .map(|entries| entries.count())
        .unwrap_or(0);
    entries == 0 && !fixture.profile().exists()
}

#[test]
fn a_piped_install_without_a_terminal_installs_the_latest_release_and_prints_next_steps() {
    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.release("v0.1.1");
    fixture.latest("v0.1.1");

    let output = fixture.install(&[]);

    assert_success(&output);
    let shell = fixture.new_shell("/usr/bin:/bin", "nemoclaw --version");
    assert_eq!(
        String::from_utf8_lossy(&shell.stdout).trim(),
        "nemoclaw 0.1.1",
        "a new shell runs the latest release"
    );
    assert_eq!(
        fixture.cli_log(),
        "",
        "onboarding needs a terminal, so it doesn't start"
    );
    let release = fs::metadata(fixture.prefix().join("v0.1.1")).unwrap();
    assert_eq!(
        release.permissions().mode() & 0o777,
        0o755,
        "the release directory follows the umask, as one the user made would"
    );
    assert!(
        text(&output).contains("nemoclaw onboard"),
        "the output names the next step:\n{}",
        text(&output)
    );
}

#[test]
fn an_interactive_terminal_continues_into_onboarding_in_the_current_directory() {
    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.latest("v0.1.0");

    let output = fixture.install_in_terminal(&[]);

    assert_success(&output);
    let log = fixture.cli_log();
    assert!(
        log.starts_with("0.1.0 onboard stdin=terminal"),
        "onboarding reads the terminal, not the piped script: {log:?}\n{}",
        text(&output)
    );
    assert!(
        log.trim_end()
            .ends_with(&format!("cwd={}", fixture.home.display())),
        "onboarding saves its YAML where the user ran the command: {log:?}"
    );
}

#[test]
fn failed_onboarding_does_not_suggest_rerunning_onboard_when_deployment_yaml_was_saved() {
    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.latest("v0.1.0");

    let saved = fixture
        .terminal(&[])
        .env("NEMOCLAW_TEST_WRITE_DEPLOYMENT", "1")
        .env("NEMOCLAW_TEST_ONBOARD_EXIT", "1")
        .output()
        .unwrap();
    assert!(!saved.status.success());
    let saved_text = text(&saved);
    assert!(
        saved_text.contains("deployment.yaml was saved"),
        "saved failure must keep the file named:\n{saved_text}"
    );
    assert!(
        !saved_text.contains("rerun onboarding with:"),
        "saved failure must not suggest rerunning onboard:\n{saved_text}"
    );

    let _ = fs::remove_file(fixture.home.join("deployment.yaml"));
    let unsaved = fixture
        .terminal(&[])
        .env("NEMOCLAW_TEST_ONBOARD_EXIT", "1")
        .output()
        .unwrap();
    assert!(!unsaved.status.success());
    let unsaved_text = text(&unsaved);
    assert!(
        unsaved_text.contains("rerun onboarding with:"),
        "unsaved failure must suggest rerunning onboard:\n{unsaved_text}"
    );
    assert!(
        !unsaved_text.contains("was saved"),
        "unsaved failure must not claim deployment.yaml was saved:\n{unsaved_text}"
    );
    assert!(
        !fixture.home.join("deployment.yaml").exists(),
        "onboarding saved nothing"
    );
}

#[test]
fn rerunning_the_installer_where_deployment_yaml_exists_keeps_it_and_names_the_next_steps() {
    let fixture = Fixture::new();
    fixture.release("v0.1.1");
    fixture.latest("v0.1.1");
    let deployment = fixture.home.join("deployment.yaml");
    fs::write(&deployment, "kept\n").unwrap();

    let output = fixture.install_in_terminal(&[]);

    assert_success(&output);
    let output = text(&output);
    assert_eq!(fixture.cli_log(), "", "onboarding doesn't start:\n{output}");
    assert_eq!(fs::read_to_string(&deployment).unwrap(), "kept\n");
    assert!(
        !output.contains("was saved"),
        "the output doesn't claim the installer saved deployment.yaml:\n{output}"
    );
    let cli = fixture.prefix().join("current/bin/nemoclaw");
    for next in [
        "deployment.yaml already exists".to_owned(),
        format!("{} plan deployment.yaml", cli.display()),
        format!("{} apply deployment.yaml", cli.display()),
        format!(
            "change to an empty directory and run: {} onboard",
            cli.display()
        ),
    ] {
        assert!(
            output.contains(&next),
            "the output names {next:?}:\n{output}"
        );
    }
    let path = format!("export PATH={}", cli.parent().unwrap().display());
    assert!(
        output[output.find("deployment.yaml already exists").unwrap()..].contains(&path),
        "the PATH command follows the next steps:\n{output}"
    );
}

#[test]
fn upgrading_where_an_earlier_release_saved_deployment_yaml_names_that_releases_cli() {
    let fixture = Fixture::new();
    fixture.release("v0.1.1");
    fixture.latest("v0.1.1");
    let deployment = fixture.home.join("deployment.yaml");
    fs::write(&deployment, "kept\n").unwrap();
    assert_success(&fixture.install_in_terminal(&[]));
    fixture.release("v0.1.2");
    fixture.latest("v0.1.2");

    let output = fixture.install_in_terminal(&[]);

    assert_success(&output);
    let output = text(&output);
    assert_eq!(fs::read_to_string(&deployment).unwrap(), "kept\n");
    let next = &output[output
        .find("deployment.yaml already exists")
        .unwrap_or_else(|| panic!("onboarding was skipped:\n{output}"))..];
    assert!(
        next.contains("v0.1.1") && next.contains("bin/nemoclaw"),
        "the next steps name the earlier release's CLI:\n{output}"
    );
    assert!(
        !next.contains("apply deployment.yaml"),
        "the next steps don't apply the earlier release's deployment with this one:\n{output}"
    );
    assert!(
        next.contains("change to an empty directory and run:") && !next.contains("--output"),
        "another deployment starts in its own directory, with its own state:\n{output}"
    );
}

#[test]
fn no_onboard_where_deployment_yaml_exists_names_its_next_steps_not_onboarding() {
    let fixture = Fixture::new();
    fixture.release("v0.1.1");
    fixture.latest("v0.1.1");
    fs::write(fixture.home.join("deployment.yaml"), "kept\n").unwrap();

    let output = fixture.install_in_terminal(&["--no-onboard"]);

    assert_success(&output);
    let output = text(&output);
    assert_eq!(fixture.cli_log(), "", "onboarding doesn't start:\n{output}");
    assert!(
        output.contains("deployment.yaml already exists"),
        "{output}"
    );
    assert!(
        !output.contains("Next, create deployment YAML"),
        "the output doesn't suggest creating YAML that exists:\n{output}"
    );
}

#[test]
fn the_path_command_is_repeated_after_onboarding_only_when_nemoclaw_isnt_this_release() {
    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.latest("v0.1.0");
    let bin = fixture.prefix().join("current/bin");
    let path = format!("export PATH={}", bin.display());

    let output = fixture.install_in_terminal(&[]);

    assert_success(&output);
    let output = text(&output);
    let after = &output[output
        .find(ONBOARDED)
        .unwrap_or_else(|| panic!("onboarding finished:\n{output}"))..];
    assert!(
        after.contains(&path),
        "after onboarding, the output names the PATH command again:\n{output}"
    );

    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.latest("v0.1.0");
    let bin = fixture.prefix().join("current/bin");
    let on_path = format!("{}:{}", bin.display(), fixture.path());

    let output = fixture
        .terminal(&[])
        .env("PATH", &on_path)
        .stdin(Stdio::null())
        .output()
        .unwrap();

    assert_success(&output);
    let output = text(&output);
    assert!(output.contains(ONBOARDED), "onboarding finished:\n{output}");
    assert!(
        !output.contains("export PATH="),
        "with this release first on PATH, no PATH command is needed:\n{output}"
    );
}

#[test]
fn no_onboard_installs_without_starting_onboarding_in_a_terminal() {
    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.latest("v0.1.0");

    let output = fixture.install_in_terminal(&["--no-onboard"]);

    assert_success(&output);
    assert_eq!(fixture.cli_log(), "", "onboarding doesn't start");
    assert_eq!(
        version_of(&fixture.prefix().join("current/bin/nemoclaw")),
        "nemoclaw 0.1.0"
    );
}

#[test]
fn a_chosen_release_installs_instead_of_the_latest() {
    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.release("v0.1.1");
    fixture.latest("v0.1.1");

    let output = fixture.install(&["--version", "v0.1.0"]);

    assert_success(&output);
    assert_eq!(
        version_of(&fixture.prefix().join("current/bin/nemoclaw")),
        "nemoclaw 0.1.0"
    );
}

#[test]
fn the_installer_staging_attaches_installs_its_release_by_default() {
    let mut fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.release("v0.1.1");
    fixture.latest("v0.1.1");
    let sums = fixture.stamp("v0.1.0");

    let output = fixture.install(&[]);

    assert_success(&output);
    assert_eq!(
        version_of(&fixture.prefix().join("current/bin/nemoclaw")),
        "nemoclaw 0.1.0"
    );
    let attached = fixture.release_dir("v0.1.0").join("nemoclaw-install.sh");
    assert!(
        sums.contains(&format!("{}  nemoclaw-install.sh\n", sha256(&attached))),
        "SHA256SUMS lists the attached installer:\n{sums}"
    );
}

#[test]
fn the_attached_installer_refuses_a_replaced_archive_whose_sha256sums_was_replaced_too() {
    let mut fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.latest("v0.1.0");
    fixture.stamp("v0.1.0");
    // A complete archive and a SHA256SUMS that agree with each other, but
    // aren't what staging packed.
    let mut sums = String::new();
    for (asset, archive) in fixture.archives("v0.1.0", "0.1.0", "replaced") {
        sums.push_str(&format!("{}  {asset}\n", sha256(&archive)));
        fixture.publish("v0.1.0", &asset, &archive);
    }
    fixture.replace("/download/v0.1.0/SHA256SUMS", sums.as_bytes());

    let output = fixture.install(&[]);

    assert_failure(&output);
    assert!(nothing_installed(&fixture), "{}", text(&output));
    assert!(
        text(&output).to_lowercase().contains("checksum"),
        "the error names the failed check:\n{}",
        text(&output)
    );
}

#[test]
fn the_attached_installer_checks_another_chosen_release_against_that_releases_sha256sums() {
    let mut fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.release("v0.1.1");
    fixture.latest("v0.1.1");
    fixture.stamp("v0.1.1");

    let output = fixture.install(&["--version", "v0.1.0"]);

    assert_success(&output);
    assert_eq!(
        version_of(&fixture.prefix().join("current/bin/nemoclaw")),
        "nemoclaw 0.1.0"
    );
}

#[test]
fn a_corrupted_download_stops_the_install_and_leaves_nothing_installed() {
    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.latest("v0.1.0");
    // A complete archive whose CLI reports the right version, but not the
    // released file.
    for (asset, archive) in fixture.archives("v0.1.0", "0.1.0", "replaced") {
        fixture.publish("v0.1.0", &asset, &archive);
    }

    let output = fixture.install(&[]);

    assert_failure(&output);
    assert!(nothing_installed(&fixture), "{}", text(&output));
    assert!(
        text(&output).to_lowercase().contains("checksum"),
        "the error names the failed check:\n{}",
        text(&output)
    );
}

#[test]
fn a_release_without_this_platforms_checksum_is_not_installed() {
    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.latest("v0.1.0");
    fixture.replace("/download/v0.1.0/SHA256SUMS", b"");

    let output = fixture.install(&[]);

    assert_failure(&output);
    assert!(nothing_installed(&fixture), "{}", text(&output));
}

#[test]
fn a_bundle_that_reports_another_version_is_not_installed() {
    let fixture = Fixture::new();
    fixture.release_reporting("v0.1.0", "0.0.9");
    fixture.latest("v0.1.0");

    let output = fixture.install(&[]);

    assert_failure(&output);
    assert!(nothing_installed(&fixture), "{}", text(&output));
}

#[test]
fn a_missing_release_stops_with_the_release_named() {
    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.latest("v0.1.0");

    let output = fixture.install(&["--version", "v0.1.7"]);

    assert_failure(&output);
    assert!(nothing_installed(&fixture), "{}", text(&output));
    assert!(text(&output).contains("v0.1.7"), "{}", text(&output));
}

/// macOS 27 ships curl 8.14.1, which with `--retry` exits 0 after a failure
/// that it doesn't retry, such as a 404 or a refused connection.
#[test]
fn a_failed_request_is_named_when_curl_exits_0() {
    let fixture = Fixture::new();
    fixture.tool("curl", "#!/bin/sh\n/usr/bin/curl \"$@\" || true\n");

    let no_latest = fixture.install(&[]);
    let no_release = fixture.install(&["--version", "v0.1.7"]);
    let unreachable = fixture.install_with(
        &["--version", "v0.1.7"],
        &[("NEMOCLAW_RELEASE_URL", "http://127.0.0.1:1")],
    );
    let sums: String = PLATFORMS
        .iter()
        .map(|platform| format!("{}  nemoclaw-v0.1.8-{platform}.tar.gz\n", "0".repeat(64)))
        .collect();
    fixture.replace("/download/v0.1.8/SHA256SUMS", sums.as_bytes());
    let no_archive = fixture.install(&["--version", "v0.1.8"]);

    for (output, expected) in [
        (no_latest, "couldn't find the latest release at"),
        (
            no_release,
            "/download/v0.1.7/SHA256SUMS.\nCheck that release",
        ),
        (
            unreachable,
            "/download/v0.1.7/SHA256SUMS.\nCheck that release",
        ),
        (no_archive, ".tar.gz.\nCheck that release v0.1.8 exists"),
    ] {
        assert_failure(&output);
        assert!(text(&output).contains(expected), "{}", text(&output));
    }
    assert!(nothing_installed(&fixture));
}

#[test]
fn installing_a_second_release_keeps_the_first_usable() {
    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.release("v0.1.1");
    fixture.latest("v0.1.1");
    assert_success(&fixture.install(&["--version", "v0.1.0"]));
    let first = fixture
        .prefix()
        .join("v0.1.0/dist")
        .read_dir()
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path()
        .join("bin/nemoclaw");

    let output = fixture.install(&[]);

    assert_success(&output);
    assert_eq!(
        version_of(&first),
        "nemoclaw 0.1.0",
        "the first release stays"
    );
    let shell = fixture.new_shell("/usr/bin:/bin", "nemoclaw --version");
    assert_eq!(
        String::from_utf8_lossy(&shell.stdout).trim(),
        "nemoclaw 0.1.1",
        "a new shell runs the second release"
    );
    assert!(
        text(&output).contains(
            &first
                .parent()
                .unwrap()
                .parent()
                .unwrap()
                .display()
                .to_string()
        ),
        "the output says where the first release stays:\n{}",
        text(&output)
    );
    let profile = fs::read_to_string(fixture.profile()).unwrap();
    assert_eq!(
        profile.matches("nemoclaw/current/bin").count(),
        1,
        "the profile names the install once:\n{profile}"
    );
}

#[test]
fn reinstalling_an_installed_release_keeps_it_without_downloading_it_again() {
    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.latest("v0.1.0");
    assert_success(&fixture.install(&[]));
    let downloads = |fixture: &Fixture| {
        fixture
            .server
            .requests()
            .iter()
            .filter(|path| path.ends_with(".tar.gz"))
            .count()
    };
    assert_eq!(downloads(&fixture), 1);

    let output = fixture.install(&[]);

    assert_success(&output);
    assert_eq!(downloads(&fixture), 1, "{}", text(&output));
    assert_eq!(
        version_of(&fixture.prefix().join("current/bin/nemoclaw")),
        "nemoclaw 0.1.0"
    );
}

#[test]
fn a_directory_in_the_way_of_a_release_stops_the_install_unchanged() {
    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.latest("v0.1.0");
    let in_the_way = fixture.prefix().join("v0.1.0");
    fs::create_dir_all(&in_the_way).unwrap();
    fs::write(in_the_way.join("notes.txt"), "mine").unwrap();

    let output = fixture.install(&[]);

    assert_failure(&output);
    assert_eq!(
        fs::read_to_string(in_the_way.join("notes.txt")).unwrap(),
        "mine"
    );
    assert!(!fixture.prefix().join("current").exists());
    assert!(
        text(&output).contains(&in_the_way.display().to_string()),
        "{}",
        text(&output)
    );
}

#[test]
fn a_classic_cli_on_path_keeps_working_and_the_output_names_both() {
    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.latest("v0.1.0");
    let classic = fixture.home.join(".local/bin/nemoclaw");
    write_executable(&classic, "#!/bin/sh\necho 'nemoclaw v0.0.148'\n");
    let path = format!("{}:{}", classic.parent().unwrap().display(), fixture.path());

    let output = fixture.install_with(&[], &[("PATH", &path)]);

    assert_success(&output);
    let shell = fixture.new_shell(
        &format!("{}:/usr/bin:/bin", classic.parent().unwrap().display()),
        "nemoclaw --version",
    );
    assert_eq!(
        String::from_utf8_lossy(&shell.stdout).trim(),
        "nemoclaw v0.0.148",
        "a new shell still runs Classic"
    );
    let installed = fixture.prefix().join("current/bin/nemoclaw");
    assert_eq!(version_of(&installed), "nemoclaw 0.1.0");
    for named in [
        classic.display().to_string(),
        installed.display().to_string(),
    ] {
        assert!(
            text(&output).contains(&named),
            "the output names {named}:\n{}",
            text(&output)
        );
    }
}

#[test]
fn another_agent_configs_bundle_on_path_stays_installed_and_new_shells_run_this_release() {
    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.latest("v0.1.0");
    // As the macOS package installs a bundle in /usr/local/nemoclaw.
    let package = fixture.root.join("usr/local/nemoclaw");
    write_executable(&package.join("bin/nemoclaw"), &stand_in_cli("0.0.9"));
    fs::write(package.join("manifest.json"), "{}\n").unwrap();
    let path = format!("{}:{}", package.join("bin").display(), fixture.path());

    let output = fixture.install_with(&[], &[("PATH", &path)]);

    assert_success(&output);
    let shell = fixture.new_shell(
        &format!("{}:/usr/bin:/bin", package.join("bin").display()),
        "nemoclaw --version",
    );
    assert_eq!(
        String::from_utf8_lossy(&shell.stdout).trim(),
        "nemoclaw 0.1.0",
        "a new shell runs this release"
    );
    assert_eq!(version_of(&package.join("bin/nemoclaw")), "nemoclaw 0.0.9");
    let other = package.join("bin/nemoclaw").display().to_string();
    assert!(
        text(&output).contains(&other),
        "the output names {other}:\n{}",
        text(&output)
    );
}

#[test]
fn an_earlier_bundle_ahead_of_current_on_path_doesnt_keep_new_shells_from_this_release() {
    let fixture = Fixture::new();
    fixture.release("v0.1.1");
    fixture.latest("v0.1.1");
    let earlier = fixture.root.join("earlier");
    write_executable(&earlier.join("bin/nemoclaw"), &stand_in_cli("0.1.0"));
    fs::write(earlier.join("manifest.json"), "{}\n").unwrap();
    let current = fixture.prefix().join("current/bin");
    let path = format!(
        "{}:{}:/usr/bin:/bin",
        earlier.join("bin").display(),
        current.display()
    );

    let output = fixture.install_with(
        &[],
        &[("PATH", &format!("{}:{path}", fixture.tools.display()))],
    );

    assert_success(&output);
    let shell = fixture.new_shell(&path, "nemoclaw --version");
    assert_eq!(
        String::from_utf8_lossy(&shell.stdout).trim(),
        "nemoclaw 0.1.1",
        "a new shell runs this release:\n{}",
        text(&output)
    );
    let next = format!("{} onboard", current.join("nemoclaw").display());
    assert!(
        text(&output).contains(&next),
        "the next step names this release's CLI, not the earlier one:\n{}",
        text(&output)
    );
}

#[test]
fn an_install_directory_with_shell_metacharacters_works_from_a_new_shell() {
    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.latest("v0.1.0");
    let prefix = fixture.root.join("dollar$install quote'd \"`x`\" \\");

    let output = fixture.install(&["--install-dir", prefix.to_str().unwrap()]);

    assert_success(&output);
    let shell = fixture.new_shell("/usr/bin:/bin", "command -v nemoclaw; nemoclaw --version");
    assert_eq!(
        String::from_utf8_lossy(&shell.stdout).trim(),
        format!(
            "{}\nnemoclaw 0.1.0",
            prefix.join("current/bin/nemoclaw").display()
        ),
        "{}",
        text(&shell)
    );
}

#[test]
fn bash_on_macos_adds_to_the_startup_file_that_login_shells_read() {
    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.latest("v0.1.0");
    fixture.host("Darwin", "arm64");
    let profile = fixture.home.join(".profile");
    fs::write(&profile, "export KEPT=yes\n").unwrap();

    let output = fixture.install(&[]);

    assert_success(&output);
    assert!(
        !fixture.home.join(".bash_profile").exists(),
        "a new ~/.bash_profile would hide ~/.profile from login shells:\n{}",
        text(&output)
    );
    let shell = fixture
        .command("bash")
        .env("PATH", "/usr/bin:/bin")
        .args(["--login", "-c", "echo $KEPT; nemoclaw --version"])
        .output()
        .unwrap();
    assert_eq!(
        String::from_utf8_lossy(&shell.stdout).trim(),
        "yes\nnemoclaw 0.1.0",
        "{}",
        text(&shell)
    );
}

#[test]
fn a_release_url_override_needs_https_except_on_this_host() {
    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.latest("v0.1.0");

    let refused = fixture.install_with(&[], &[("NEMOCLAW_RELEASE_URL", "http://example.invalid")]);
    // curl reads what precedes @ as credentials for example.invalid.
    let disguised = fixture.install_with(
        &[],
        &[(
            "NEMOCLAW_RELEASE_URL",
            "http://127.0.0.1:80@example.invalid",
        )],
    );
    let local = fixture.install(&["--no-modify-path"]);

    for refused in [refused, disguised] {
        assert_failure(&refused);
        assert!(text(&refused).contains("https"), "{}", text(&refused));
    }
    assert_success(&local);
    assert!(
        text(&local).contains(&fixture.server.url()),
        "the output names the release source that replaced GitHub:\n{}",
        text(&local)
    );
    assert!(
        !fixture.profile().exists(),
        "--no-modify-path leaves startup files alone"
    );
}

#[test]
fn an_unset_shell_still_gets_path_in_a_startup_file() {
    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.latest("v0.1.0");
    let mut command = fixture.piped(&[]);
    command.env_remove("SHELL");

    let output = fixture.finish(command);

    // dash keeps SHELL unset; bash as sh sets it to the user's login shell.
    assert_success(&output);
    let added = text(&output)
        .lines()
        .find_map(|line| {
            line.split_once(" to the start of PATH in ")
                .map(|(_, file)| file.to_owned())
        })
        .unwrap_or_else(|| panic!("the output names the startup file:\n{}", text(&output)));
    let shell = fixture
        .command("sh")
        .env("PATH", "/usr/bin:/bin")
        .arg("-c")
        .arg(format!(". '{added}'; nemoclaw --version"))
        .output()
        .unwrap();
    assert_eq!(
        String::from_utf8_lossy(&shell.stdout).trim(),
        "nemoclaw 0.1.0",
        "{}",
        text(&output)
    );
}

#[test]
fn zsh_gets_path_in_its_startup_file() {
    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.latest("v0.1.0");
    let zdotdir = fixture.root.join("zsh");

    let output = fixture.install_with(
        &[],
        &[
            ("SHELL", "/bin/zsh"),
            ("ZDOTDIR", zdotdir.to_str().unwrap()),
        ],
    );

    assert_success(&output);
    // The line is POSIX, so sh reads it as zsh would, where zsh isn't installed.
    let shell = fixture
        .command("sh")
        .env("PATH", "/usr/bin:/bin")
        .arg("-c")
        .arg(format!(
            ". '{}/.zshrc'; nemoclaw --version",
            zdotdir.display()
        ))
        .output()
        .unwrap();
    assert_eq!(
        String::from_utf8_lossy(&shell.stdout).trim(),
        "nemoclaw 0.1.0",
        "{}",
        text(&output)
    );
}

#[test]
fn reinstalling_into_a_directory_given_with_a_trailing_slash_names_no_other_cli() {
    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.latest("v0.1.0");
    let prefix = format!("{}/", fixture.prefix().display());
    let current = fixture.prefix().join("current/bin");
    let path = format!("{}:{}", current.display(), fixture.path());
    assert_success(&fixture.install(&["--install-dir", &prefix]));

    let output = fixture.install_with(&["--install-dir", &prefix], &[("PATH", &path)]);

    assert_success(&output);
    assert!(
        !text(&output).contains("comes first on PATH"),
        "the installed CLI is this release:\n{}",
        text(&output)
    );
}

#[test]
fn a_hangup_interrupt_or_termination_while_unpacking_leaves_nothing_behind() {
    for signal in ["HUP", "INT", "TERM"] {
        let fixture = Fixture::new();
        fixture.release("v0.1.0");
        fixture.latest("v0.1.0");
        let unpacking = fixture.home.join("unpacking");
        // tar starts unpacking, then waits for the signal.
        fixture.tool("tar", "#!/bin/sh\n: > \"$HOME/unpacking\"\nexec sleep 30\n");
        let mut command = fixture.piped(&[]);
        std::os::unix::process::CommandExt::process_group(&mut command, 0);
        let mut child = command.spawn().unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(fixture.script.as_bytes())
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(30);
        while !unpacking.exists() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(50));
        }
        assert!(unpacking.exists(), "{signal}: the installer reached tar");

        let killed = Command::new("kill")
            .arg(format!("-{signal}"))
            .arg(format!("-{}", child.id()))
            .status()
            .unwrap();
        let output = child.wait_with_output().unwrap();

        assert!(killed.success());
        assert_failure(&output);
        let prefix: Vec<_> = fs::read_dir(fixture.prefix())
            .map(|entries| entries.flatten().map(|entry| entry.file_name()).collect())
            .unwrap_or_default();
        assert!(prefix.is_empty(), "{signal}: the prefix holds {prefix:?}");
        let downloads: Vec<_> = fs::read_dir(&fixture.root)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with("nemoclaw-install."))
            .collect();
        assert!(
            downloads.is_empty(),
            "{signal}: downloads remain: {downloads:?}"
        );
    }
}

#[test]
fn unsupported_hosts_are_refused_before_anything_is_downloaded() {
    let cases: [(&str, &str, &str, &str); 5] = [
        ("an Intel Mac", "Darwin", "x86_64", "darwin_amd64"),
        ("Windows", "MINGW64_NT-10.0-26100", "x86_64", "WSL"),
        ("an old glibc", "Linux", "x86_64", "2.35"),
        ("musl", "Linux", "aarch64", "glibc"),
        ("a 32-bit Arm board", "Linux", "armv7l", "armv7l"),
    ];
    for (host, os, arch, explanation) in cases {
        let fixture = Fixture::new();
        fixture.release("v0.1.0");
        fixture.latest("v0.1.0");
        fixture.host(os, arch);
        fixture.tool("sysctl", "#!/bin/sh\necho 0\n");
        fixture.tool(
            "getconf",
            if host == "musl" {
                "#!/bin/sh\nexit 1\n"
            } else {
                "#!/bin/sh\necho 'glibc 2.31'\n"
            },
        );

        let output = fixture.install(&[]);

        assert_failure(&output);
        assert!(
            fixture.server.requests().is_empty(),
            "{host}: nothing is downloaded: {:?}",
            fixture.server.requests()
        );
        assert!(nothing_installed(&fixture), "{host}: {}", text(&output));
        assert!(
            text(&output).contains(explanation),
            "{host}: the output explains the refusal with {explanation:?}:\n{}",
            text(&output)
        );
    }
}

#[test]
fn a_terminal_under_rosetta_installs_the_apple_silicon_bundle() {
    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.latest("v0.1.0");
    fixture.host("Darwin", "x86_64");
    fixture.tool(
        "sysctl",
        "#!/bin/sh\n[ \"$2\" = sysctl.proc_translated ] && echo 1\n",
    );

    let output = fixture.install(&[]);

    assert_success(&output);
    assert!(fixture
        .prefix()
        .join("v0.1.0/dist/darwin_arm64/bin/nemoclaw")
        .exists());
}

#[test]
fn a_classic_release_is_refused_before_anything_is_downloaded() {
    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.latest("v0.1.0");

    let output = fixture.install(&["--version", "v0.0.148"]);

    assert_failure(&output);
    assert!(fixture.server.requests().is_empty());
    assert!(text(&output).contains("Classic"), "{}", text(&output));
}

/// Publish the bundle that `NEMOCLAW_TEST_BUNDLE` names as the latest release.
fn publish_test_bundle(fixture: &Fixture) {
    let bundle = PathBuf::from(std::env::var("NEMOCLAW_TEST_BUNDLE").unwrap());
    let platform = bundle.file_name().unwrap().to_str().unwrap().to_owned();
    let reported = version_of(&bundle.join("bin/nemoclaw"));
    let tag = format!("v{}", reported.trim_start_matches("nemoclaw "));
    let asset = format!("nemoclaw-{tag}-{platform}.tar.gz");
    let archive = fixture.root.join(&asset);
    pack(bundle.parent().unwrap().parent().unwrap(), &archive);
    fixture.publish(&tag, &asset, &archive);
    fixture.replace(
        &format!("/download/{tag}/SHA256SUMS"),
        format!("{}  {asset}\n", sha256(&archive)).as_bytes(),
    );
    fixture.latest(&tag);
}

#[test]
#[ignore = "needs NEMOCLAW_TEST_BUNDLE, a real bundle's dist/PLATFORM directory"]
fn onboarding_started_by_the_installer_reads_keys_from_the_terminal() {
    let fixture = Fixture::new();
    publish_test_bundle(&fixture);

    // Enter on the welcome screen opens the harness question, which offers Hermes.
    let (seen, output) = fixture.type_in_terminal("Press Enter to start", b"\r", "Hermes");

    assert!(seen, "onboarding moved past its welcome screen:\n{output}");
}

#[test]
#[ignore = "needs NEMOCLAW_TEST_BUNDLE, a real bundle's dist/PLATFORM directory"]
fn an_installed_bundle_finds_its_own_files_from_a_new_shell() {
    let fixture = Fixture::new();
    publish_test_bundle(&fixture);
    let document = std::env::current_dir()
        .unwrap()
        .join("crates/nemoclaw-e2e/cases/docker-dummy.yaml");
    let project = fixture.root.join("project");

    let output = fixture.install(&[]);

    assert_success(&output);
    let shell = fixture.new_shell(
        "/usr/bin:/bin",
        &format!(
            "nemoclaw export --format hcl '{}' --output '{}'",
            document.display(),
            project.display()
        ),
    );
    assert!(
        shell.status.success(),
        "the installed CLI writes a document out as HCL with its bundle:\n{}",
        text(&shell)
    );
    assert!(project.read_dir().unwrap().next().is_some());
}
