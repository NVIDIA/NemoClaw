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
//! commands it runs, and puts stand-ins for `uname`, `getconf`, `sysctl`, and
//! `gh` first on `PATH` where a test needs another host or tool.
//!
//! The ignored test installs a real bundle: set `NEMOCLAW_TEST_BUNDLE` to an
//! extracted bundle's `dist/PLATFORM` directory for this host's platform.

use std::{
    collections::HashMap,
    fs,
    io::{BufRead, BufReader, Write},
    net::{TcpListener, TcpStream},
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    thread,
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
fn stand_in_cli(version: &str) -> String {
    format!(
        r#"#!/bin/sh
if [ "$1" = --version ]; then
  echo "nemoclaw {version}"
  exit 0
fi
if [ -t 0 ]; then input=terminal; else input=other; fi
echo "{version} $* stdin=$input cwd=$(pwd)" >> "$HOME/nemoclaw.log"
"#
    )
}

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
        // GitHub CLI isn't signed in unless a test says otherwise, whatever the
        // host's own gh would report.
        write_executable(&tools.join("gh"), "#!/bin/sh\nexit 1\n");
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
        self.server.route(
            &format!("/download/{tag}/SHA256SUMS"),
            Route::File(sums.into_bytes()),
        );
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
        // The usual umask, whatever the test runner's is.
        let mut command = self.command("sh");
        command
            .args(["-c", "umask 022 && exec sh -s -- \"$@\"", "sh"])
            .args(args)
            .envs(env.iter().copied())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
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
        let script = self.root.join("install.sh");
        fs::write(&script, &self.script).unwrap();
        let line = format!("cat '{}' | sh -s -- {}", script.display(), args.join(" "));
        let mut command = self.command("script");
        if cfg!(target_os = "macos") {
            command.args(["-q", "/dev/null", "sh", "-c", &line]);
        } else {
            command.args(["-q", "-e", "-c", &line, "/dev/null"]);
        }
        command.stdin(Stdio::null()).output().unwrap()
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
fn a_script_stamped_with_a_release_installs_that_release_by_default() {
    let mut fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.release("v0.1.1");
    fixture.latest("v0.1.1");
    assert!(fixture.script.contains("\nrelease_tag=\n"));
    fixture.script = fixture
        .script
        .replace("\nrelease_tag=\n", "\nrelease_tag=v0.1.0\n");

    let output = fixture.install(&[]);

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

/// A signed-in GitHub CLI that records each attestation it's asked to verify
/// and accepts files whose names don't contain `reject`.
const ATTESTING_GH: &str = r#"#!/bin/sh
[ "$1 $2" = "auth status" ] && exit 0
if [ "$1 $2" = "attestation verify" ]; then
  echo "$3 $4 $5" >> "$HOME/gh.log"
  case "$(cat "$3")" in *reject*) exit 1 ;; esac
  exit 0
fi
exit 1
"#;

#[test]
fn a_signed_in_github_cli_verifies_the_archive_and_checksums_attestations() {
    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.latest("v0.1.0");
    fixture.tool("gh", ATTESTING_GH);

    let output = fixture.install(&[]);

    assert_success(&output);
    let log = fs::read_to_string(fixture.home.join("gh.log")).unwrap_or_default();
    for file in [
        "SHA256SUMS --repo NVIDIA/NemoClaw",
        ".tar.gz --repo NVIDIA/NemoClaw",
    ] {
        assert!(
            log.lines().any(|line| line.contains(file)),
            "gh verified {file}: {log:?}"
        );
    }
}

#[test]
fn a_failed_attestation_stops_the_install_and_leaves_nothing_installed() {
    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.latest("v0.1.0");
    fixture.tool("gh", ATTESTING_GH);
    let sums = fixture.root.join("sums");
    // Checksums that still match, with a line the stand-in gh rejects.
    let published = Command::new("curl")
        .args(["-fsS", "-o"])
        .arg(&sums)
        .arg(format!(
            "{}/download/v0.1.0/SHA256SUMS",
            fixture.server.url()
        ))
        .status()
        .unwrap();
    assert!(published.success());
    let mut contents = fs::read_to_string(&sums).unwrap();
    contents.push_str("0000  reject\n");
    fixture.replace("/download/v0.1.0/SHA256SUMS", contents.as_bytes());

    let output = fixture.install(&[]);

    assert_failure(&output);
    assert!(nothing_installed(&fixture), "{}", text(&output));
    assert!(
        text(&output).to_lowercase().contains("attestation"),
        "{}",
        text(&output)
    );
}

#[test]
fn requiring_attestations_without_a_signed_in_github_cli_stops_before_downloading() {
    let fixture = Fixture::new();
    fixture.release("v0.1.0");
    fixture.latest("v0.1.0");

    let output = fixture.install(&["--require-attestation"]);

    assert_failure(&output);
    assert!(
        !fixture
            .server
            .requests()
            .iter()
            .any(|path| path.starts_with("/download/")),
        "{:?}",
        fixture.server.requests()
    );
    assert!(text(&output).contains("gh auth login"), "{}", text(&output));
}

#[test]
#[ignore = "needs NEMOCLAW_TEST_BUNDLE, a real bundle's dist/PLATFORM directory"]
fn an_installed_bundle_finds_its_own_files_from_a_new_shell() {
    let bundle = PathBuf::from(std::env::var("NEMOCLAW_TEST_BUNDLE").unwrap());
    let platform = bundle.file_name().unwrap().to_str().unwrap().to_owned();
    let reported = version_of(&bundle.join("bin/nemoclaw"));
    let tag = format!("v{}", reported.trim_start_matches("nemoclaw "));
    let fixture = Fixture::new();
    let asset = format!("nemoclaw-{tag}-{platform}.tar.gz");
    let archive = fixture.root.join(&asset);
    pack(bundle.parent().unwrap().parent().unwrap(), &archive);
    fixture.publish(&tag, &asset, &archive);
    fixture.replace(
        &format!("/download/{tag}/SHA256SUMS"),
        format!("{}  {asset}\n", sha256(&archive)).as_bytes(),
    );
    fixture.latest(&tag);
    let document = std::env::current_dir()
        .unwrap()
        .join("crates/nemoclaw-e2e/cases/docker-dummy.yaml");
    let project = fixture.root.join("project");

    let output = fixture.install(&[]);

    assert_success(&output);
    let shell = fixture.new_shell(
        "/usr/bin:/bin",
        &format!(
            "nemoclaw compile '{}' --output '{}'",
            document.display(),
            project.display()
        ),
    );
    assert!(
        shell.status.success(),
        "the installed CLI compiles a document with its bundle:\n{}",
        text(&shell)
    );
    assert!(project.read_dir().unwrap().next().is_some());
}
