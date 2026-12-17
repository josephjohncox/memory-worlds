"""Harness exports contain file references, never secrets or global mutations."""

import hashlib
import json
import os
import socket
import stat
import subprocess
import sys
import tomllib
from pathlib import Path

import pytest

from memory_worlds import client_setup, setup_config, setup_files
from memory_worlds.cli import parser, run
from memory_worlds.client_setup import mcp_fragment, pi_profile_path
from memory_worlds.errors import Conflict, MemoryError
from memory_worlds.setup_config import SetupConfig, load_config, save_config
from memory_worlds.setup_files import private_read, read_json, write_private
from memory_worlds.setup_provision import apply_setup


@pytest.fixture
def installation(tmp_path):
    provider = {
        "provider": "openai-compatible",
        "model": "local",
        "base_url": "http://localhost:9/v1",
    }
    config = SetupConfig(
        data_dir=tmp_path / "source",
        state_dir=tmp_path / "state",
        extraction=provider,
        embedding=provider,
    )
    path = tmp_path / "config" / "setup $HOME `literal`.toml"
    save_config(config, path)
    apply_setup(config)
    return config, path


@pytest.mark.parametrize("client", ["codex", "claude", "opencode"])
def test_mcp_exports_are_literal_private_connections(installation, tmp_path, client, capsys):
    config, path = installation
    output = tmp_path / "export" / f"{client}.config"
    run(
        parser().parse_args(
            [
                "clients",
                "export",
                "--client",
                client,
                "--config",
                str(path),
                "--output",
                str(output),
            ]
        )
    )
    receipt = json.loads(capsys.readouterr().out)
    assert receipt["global_settings_changed"] is False
    assert receipt["automatic_capture"] is False
    raw = output.read_bytes()
    for name in ("personal.token", "operator.token", "graph.token"):
        assert private_read(config.path(name)).strip() not in raw
    assert stat.S_IMODE(output.stat().st_mode) == 0o600
    assert stat.S_IMODE(output.parent.stat().st_mode) == 0o700
    payload = tomllib.loads(raw.decode()) if client == "codex" else json.loads(raw)
    if client == "codex":
        server = payload["mcp_servers"]["memory-worlds"]
        command = [server["command"], *server["args"]]
    elif client == "claude":
        server = payload["mcpServers"]["memory-worlds"]
        command = [server["command"], *server["args"]]
    else:
        server = payload["mcp"]["memory-worlds"]
        assert server["type"] == "local" and server["enabled"] is True
        command = server["command"]
    assert command[:4] == [str(Path(sys.executable).absolute()), "-I", "-m", "memory_worlds.cli"]
    assert command[-3:] == ["--token-file", str(config.path("personal.token")), "mcp"]
    assert "operator.token" not in str(command)
    before = output.read_bytes()
    with pytest.raises(MemoryError):
        run(
            parser().parse_args(
                [
                    "clients",
                    "export",
                    "--client",
                    client,
                    "--config",
                    str(path),
                    "--output",
                    str(output),
                ]
            )
        )
    assert output.read_bytes() == before


def test_native_profile_has_separate_private_read_and_write_selection(
    installation, tmp_path, capsys
):
    config, path = installation
    output = tmp_path / "export" / "native.json"
    run(
        parser().parse_args(
            [
                "clients",
                "profile",
                "--config",
                str(path),
                "--output",
                str(output),
            ]
        )
    )
    capsys.readouterr()
    profile = json.loads(output.read_bytes())
    assert set(profile) == {"url", "tokenFile", "readScopes", "writeScope"}
    assert profile["readScopes"] == [profile["writeScope"]]
    assert profile["tokenFile"] == str(config.path("personal.token"))
    assert not any(key in profile for key in ("automaticCapture", "sharing", "retrieval"))


def test_codex_export_preserves_non_bmp_runtime_and_token_paths(monkeypatch):
    runtime = "/tmp/工具 🐍/bin/python"
    token = "/tmp/私有 🧠/agent.token"
    monkeypatch.setattr(sys, "executable", runtime)
    fragment = mcp_fragment("codex", {"url": "http://127.0.0.1:8787", "tokenFile": token})
    server = tomllib.loads(fragment.decode())["mcp_servers"]["memory-worlds"]
    assert server["command"] == runtime
    assert server["args"][-3:] == ["--token-file", token, "mcp"]


@pytest.mark.parametrize("profile", ["work", "corporate"])
def test_absent_profiles_do_not_create_an_output(installation, tmp_path, profile):
    _, path = installation
    output = tmp_path / "export" / "absent.json"
    with pytest.raises(MemoryError):
        run(
            parser().parse_args(
                [
                    "clients",
                    "profile",
                    "--config",
                    str(path),
                    "--profile",
                    profile,
                    "--output",
                    str(output),
                ]
            )
        )
    assert not output.exists()


def test_changed_agent_token_is_refused_without_exposing_it(installation, tmp_path):
    config, path = installation
    config.path("personal.token").write_text("PRIVATE-CHANGED-CREDENTIAL\n")
    output = tmp_path / "export" / "native.json"
    with pytest.raises(MemoryError, match="changed outside setup"):
        run(
            parser().parse_args(
                [
                    "clients",
                    "profile",
                    "--config",
                    str(path),
                    "--output",
                    str(output),
                ]
            )
        )
    assert not output.exists()


def applied_setup(tmp_path, name, **changes):
    provider = {
        "provider": "openai-compatible",
        "model": "local",
        "base_url": "http://localhost:9/v1",
    }
    values = {
        "instance": name,
        "data_dir": tmp_path / f"{name}-source",
        "state_dir": tmp_path / f"{name}-state",
        "extraction": provider,
        "embedding": provider,
    } | changes
    config = SetupConfig.model_validate(values)
    path = tmp_path / name / "setup.toml"
    save_config(config, path)
    apply_setup(config)
    return config, path


def test_pi_profile_returns_only_the_verified_personal_profile_without_reading_a_token(
    installation, monkeypatch, capsys
):
    config, path = installation
    reads = []

    def recording(real):
        def read(target, *args, **kwargs):
            reads.append(Path(target).name)
            return real(target, *args, **kwargs)

        return read

    for module in (setup_files, client_setup, setup_config):
        monkeypatch.setattr(module, "private_read", recording(module.private_read))

    def no_network(*args, **kwargs):
        raise AssertionError("pi-profile must be offline")

    monkeypatch.setattr(socket.socket, "connect", no_network)
    expected = config.path("pi-personal.json")
    assert pi_profile_path(load_config(path)) == expected
    run(parser().parse_args(["setup", "pi-profile", "--config", str(path)]))
    assert json.loads(capsys.readouterr().out) == {"profile": str(expected)}
    assert set(reads) == {path.name, "state.json", "pi-personal.json"}


def test_pi_profile_does_not_need_or_expose_the_agent_credential(installation, capsys):
    config, path = installation
    token = private_read(config.path("personal.token")).strip()
    os.unlink(config.path("personal.token"))
    run(parser().parse_args(["setup", "--config", str(path), "pi-profile"]))
    output = capsys.readouterr().out
    assert token.decode() not in output
    assert json.loads(output) == {"profile": str(config.path("pi-personal.json"))}


def test_flagless_pi_profile_uses_the_standard_default_in_a_clean_process(installation, tmp_path):
    config, _ = installation
    home = tmp_path / "home"
    default = home / ".config/memory-worlds/setup.toml"
    save_config(config, default)
    environment = {"HOME": str(home), "PATH": os.environ.get("PATH", "/usr/bin:/bin")}
    result = subprocess.run(
        [sys.executable, "-I", "-m", "memory_worlds.cli", "setup", "pi-profile"],
        env=environment,
        capture_output=True,
        text=True,
        timeout=30,
        cwd=tmp_path,
    )
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == {"profile": str(config.path("pi-personal.json"))}
    absent = subprocess.run(
        [sys.executable, "-I", "-m", "memory_worlds.cli", "setup", "pi-profile"],
        env={**environment, "HOME": str(tmp_path / "empty")},
        capture_output=True,
        text=True,
        timeout=30,
        cwd=tmp_path,
    )
    assert absent.returncode == 1 and absent.stdout == ""
    assert "run `mise run setup`" in absent.stderr and "--config FILE" in absent.stderr


def test_pi_profile_refuses_disabled_generation(tmp_path):
    config, path = applied_setup(tmp_path, "disabled", pi_profiles=False)
    assert not config.path("pi-personal.json").exists()
    with pytest.raises(MemoryError, match="does not generate Pi profiles"):
        pi_profile_path(load_config(path))


def test_pi_profile_refuses_an_unapplied_setup(tmp_path):
    provider = {
        "provider": "openai-compatible",
        "model": "m",
        "base_url": "http://localhost:9",
    }
    config = SetupConfig.model_validate(
        {
            "data_dir": tmp_path / "d",
            "state_dir": tmp_path / "s",
            "extraction": provider,
            "embedding": provider,
        }
    )
    with pytest.raises(MemoryError, match="has not been applied"):
        pi_profile_path(config)
    assert not config.state_dir.exists()


def test_pi_profile_refuses_a_missing_profile_and_never_selects_another(installation):
    config, path = installation
    decoy = config.path("pi-work.json")
    write_private(decoy, config.path("pi-personal.json").read_bytes())
    os.unlink(config.path("pi-personal.json"))
    with pytest.raises(MemoryError, match="missing"):
        pi_profile_path(load_config(path))


@pytest.mark.parametrize("tamper", ["content", "oversize", "symlink", "hardlink"])
def test_pi_profile_refuses_a_tampered_managed_profile(installation, tmp_path, tamper):
    config, path = installation
    profile = config.path("pi-personal.json")
    original = profile.read_bytes()
    if tamper == "content":
        profile.write_bytes(original.replace(b"8787", b"8788"))
    elif tamper == "oversize":
        profile.write_bytes(original + b" " * 70000)
    elif tamper == "symlink":
        copy = tmp_path / "copy.json"
        copy.write_bytes(original)
        profile.unlink()
        profile.symlink_to(copy)
    else:
        os.link(profile, tmp_path / "second-name.json")
    with pytest.raises(MemoryError):
        pi_profile_path(load_config(path))


def test_pi_profile_refuses_incomplete_or_changed_state(installation, tmp_path):
    config, path = installation
    state_path = config.path("state.json")
    original = state_path.read_bytes()
    digest = hashlib.sha256(original).hexdigest()
    for field, replacement in (
        ("stage", "reconfiguring"),
        ("files", {}),
        ("resources", {}),
        ("authority_id", ""),
        ("instance", "another"),
        ("config_digest", "0" * 64),
    ):
        state = read_json(state_path) | {field: replacement}
        updated = (json.dumps(state, sort_keys=True) + "\n").encode()
        digest = write_private(state_path, updated, expected_hash=digest)
        with pytest.raises(MemoryError):
            pi_profile_path(load_config(path))
        digest = write_private(state_path, original, expected_hash=digest)
    assert pi_profile_path(load_config(path)) == config.path("pi-personal.json")


def test_pi_profile_refuses_a_changed_setup_configuration(installation):
    config, path = installation
    changed = config.model_copy(update={"port": config.port + 1})
    with pytest.raises(Conflict, match="config changed"):
        pi_profile_path(changed)


def test_claude_plugin_manifest_and_mcp_form_one_connection():
    root = Path(__file__).resolve().parents[1] / "plugins/claude"
    manifest = json.loads((root / ".claude-plugin/plugin.json").read_bytes())
    mcp = json.loads((root / ".mcp.json").read_bytes())["mcpServers"]
    assert manifest["name"] == "memory-worlds"
    assert manifest["license"] == "Apache-2.0"
    assert set(mcp) == {"memory-worlds"}
    assert mcp["memory-worlds"]["command"] == "${user_config.runtime_python}"
    assert mcp["memory-worlds"]["args"][-1] == "mcp"
    assert "hooks" not in manifest
    assert "runtime_python" in manifest["userConfig"]


def test_export_command_runs_without_network_or_admin_token(installation, tmp_path):
    _, path = installation
    output = tmp_path / "export" / "codex.toml"
    result = subprocess.run(
        [
            sys.executable,
            "-I",
            "-m",
            "memory_worlds.cli",
            "clients",
            "export",
            "--client",
            "codex",
            "--config",
            str(path),
            "--output",
            str(output),
        ],
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)["format"] == "codex"
