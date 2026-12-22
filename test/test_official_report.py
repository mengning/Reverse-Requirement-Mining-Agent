import io
import hashlib
import os
from types import SimpleNamespace
import json
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "mining"))
import official_mining as mining


TABLE = """| 功能模块 | 关键参数/入口 | 核心行为简述 | 本次状态 |
|---|---|---|---|
| 展开 | 文件 | 路径逐行展示 | 已实测 |
| 反向 | -u | 从路径重建 | 仅文档声明 |
| 终端 | tty | 颜色交互 | 未探索 |"""


class CleanupTests(unittest.TestCase):
    def test_only_confirmed_auto_removal_is_safe(self):
        cid = "f9b9fd533cbf"
        label = "devstar-mining-run=" + "a"*32
        missing = "Error response from daemon: No such container: " + cid
        for error, remaining, ok in [(missing, [], True), (missing, [cid], False),
                                     (missing+"1", [], False), ("permission denied", [], False),
                                     (missing+"\nconnection lost", [], False), ("", [], False)]:
            failure = mining.subprocess.CalledProcessError(1, "docker", stderr=error)
            with self.subTest(error=error, remaining=remaining), \
                 patch.object(mining, "labeled_containers", side_effect=[[cid],remaining]) as listing, \
                 patch.object(mining.subprocess, "run", side_effect=failure):
                if ok:
                    mining.stop_probes(label, {})
                    self.assertEqual(listing.call_count, 2)
                else:
                    with self.assertRaises(mining.subprocess.CalledProcessError):
                        mining.stop_probes(label, {})


def report():
    parts = ["让人按行搜索 JSON 字段。", TABLE, "本例给出一行路径 [实测 OBS-7]。",
             "还没确认终端着色。", "只将此例交给规格维护。"]
    return "\n\n".join(f"## {n}. {title}\n\n{text}"
                       for n, (title, text) in enumerate(zip(mining.SECTIONS, parts), 1))


class ReportTest(unittest.TestCase):
    def test_rewritten_failed_fixture_needs_new_direct_probe(self):
        checks = mining.FixtureChecks()
        checks.record("./executable /tmp/input.json # OBS-2", 3, "unexpected EOF")
        checks.check()  # A deliberate invalid-input test remains valid.
        checks.record("printf '{}' > /tmp/input.json", 0, "")
        checks.record("cat /tmp/input.json", 0, "{}")
        checks.record("./executable /tmp/other.json # OBS-3", 0, "ok")
        with self.assertRaisesRegex(ValueError, "重新直接调用"):
            checks.check()
        checks.record("./executable /tmp/input.json # OBS-4", 0, "json = {};")
        checks.check()

    def test_recheck_guidance_is_not_reference_output(self):
        class Runner:
            def execute(self, action):
                failed = action["command"].endswith("# OBS-1")
                return {"returncode": 3 if failed else 0, "output": "bad input" if failed else ""}

        class Env(mining.ProbeChecks, Runner):
            pass

        env = Env()
        env.execute({"command": "./executable /tmp/input.json # OBS-1"})
        rewrite = env.execute({"command": "printf '{}' > /tmp/input.json"})
        self.assertEqual(rewrite["required_recheck"], ["/tmp/input.json"])
        self.assertEqual(rewrite["output"], "")
        self.assertNotIn("required_recheck", env.execute({"command": "./executable /tmp/input.json # OBS-2"}))

    def test_heading_feedback_identifies_only_the_incorrect_title(self):
        text = report().replace(mining.SECTIONS[3], "关键边界与未验证范围")
        with self.assertRaisesRegex(ValueError, "第4节.*## 4. 关键边界、限制与未验证范围") as err:
            mining.validate_report(text, {})
        self.assertNotIn(mining.SECTIONS[0], str(err.exception))

    def test_combined_report_preflights_saved_draft_before_submit(self):
        commands = []

        class Runner:
            def execute(self, action):
                commands.append(action["command"])
                return {"returncode": 0, "output": ""}

        class Env(mining.ProbeChecks, Runner):
            pass

        env = Env()
        env.execute({"command": "./executable -p cat dog /tmp/t # OBS-7"})
        submit = "echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT"
        draft = "cat >> /workspace/requirements-mining.md <<'EOF'\ntext\nEOF"
        with patch.object(mining, "read_workspace_report") as read:
            for extra, passed in [("\n## Appendix\nextra", False), ("", True)]:
                commands.clear()
                read.return_value = (report() + extra).encode()
                action = {"command": draft + "\n" + submit}
                result = env.execute(action)
                self.assertEqual(result["returncode"], 0 if passed else 1)
                self.assertEqual(commands, [draft, submit] if passed else [draft])
                self.assertEqual(action["command"], draft + "\n" + submit)
            commands.clear()
            self.assertEqual(env.execute({"command": draft + "\necho injected\nEOF\n" + submit})["returncode"], 1)
            self.assertEqual(commands, [])

    def test_submission_preflight_cannot_invent_or_share_evidence(self):
        commands = []

        class Runner:
            def execute(self, action):
                commands.append(action["command"])
                return {"returncode": 0, "output": "actual"}

        class Env(mining.ProbeChecks, Runner):
            pass

        env = Env()
        submit = {"command": "echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT"}
        probe = "./executable -p cat dog /tmp/t # OBS-7"
        for sep in ("\n", "; ", " && "):
            combined = "printf draft > /workspace/requirements-mining.md" + sep + submit["command"]
            refusal = env.execute({"command": combined})
            self.assertEqual(refusal["returncode"], 1)
            self.assertNotIn("COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT", refusal["output"])
            self.assertEqual(commands, [])
        with patch.object(mining, "read_workspace_report") as draft:
            draft.return_value = report().encode()
            env.execute({"command": "printf x; " + probe})
            self.assertEqual(env.execute(submit)["returncode"], 1)
            self.assertEqual(commands, [])
            env.execute({"command": probe})
            refused = env.execute({"command": "./executable x # OBS-7"})
            self.assertEqual(refused["returncode"], -1)
            self.assertIn("# OBS-1 ", refused["exception_info"])
            for bad in [report().replace(TABLE, "前言\n" + TABLE),
                        report().replace("[实测 OBS-7]", "OBS-7")]:
                draft.return_value = bad.encode()
                self.assertEqual(env.execute(submit)["returncode"], 1)
            draft.return_value = report().encode()
            self.assertEqual(env.execute(submit)["returncode"], 0)
            self.assertEqual(Env().execute(submit)["returncode"], 1)
            self.assertEqual(commands, [probe, submit["command"]])

    def test_rejected_collision_is_not_evidence_for_the_second_command(self):
        class Runner:
            def execute(self, action):
                return {"returncode": 0, "output": "ok"}

        class Env(mining.ProbeChecks, Runner):
            pass

        env = Env()
        submit = {"command": "echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT"}
        env.execute({"command": "./executable a # OBS-7"})
        self.assertEqual(env.execute({"command": "cd /workspace && ./executable b # OBS-7"})["returncode"], -1)
        draft = report().replace("本例给出一行路径", "`./executable b`")
        with patch.object(mining, "read_workspace_report", return_value=draft.encode()):
            self.assertEqual(env.execute(submit)["returncode"], 1)
        env.execute({"command": "./executable b # OBS-9"})
        with patch.object(mining, "read_workspace_report", return_value=draft.encode()):
            failure = env.execute(submit)
            self.assertEqual(failure["returncode"], 1)
            line = draft.count("\n", 0, draft.index("`./executable b`")) + 1
            self.assertIn(f"正文第{line}行", failure["output"])
            self.assertIn("同段标注对应编号：[实测 OBS-9]", failure["output"])
        with patch.object(mining, "read_workspace_report", return_value=draft.replace("OBS-7", "OBS-9").encode()):
            self.assertEqual(env.execute(submit)["returncode"], 0)

    def test_exact_inline_probe_only_and_preserve_documentation_note(self):
        note = "公开说明见 `README.md`；帮助输出来自 OBS-7。"
        draft = report().replace(TABLE, note + "\n\n" + TABLE).replace("[实测 OBS-7]", "`./executable file # OBS-7`")
        body = self.issue(draft, commands=("cd /workspace && ./executable file # OBS-7",))
        self.assertEqual(body.count(note), 1)
        self.assertLess(body.index(note), body.index("## 2."))
        self.assertIn("`./executable file # OBS-7` [实测 OBS-7]",body)
        for bad in [draft.replace("file", "other"), draft.replace("file", "file | cat"),
                    draft.replace("已实测", "未知"), draft.replace(note, "前言"),
                    draft.replace(note, note + " | 漏列"), draft.replace(note, "公开说明见 OBS-999。")]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.issue(bad)
        for code in [-1, False, 256, 127]:
            self.assertFalse(mining.confirmed_reference_result("./executable", code, "", "executable"))

    def test_handoff_carries_only_requested_options_present_in_report(self):
        with patch.dict(mining.os.environ, MINING_REQUESTED_OPTIONS="-u --private-not-in-report abc"):
            body = self.issue()
            self.assertIn("原请求提及的选项：`-u`。", body)
            self.assertLess(body.index("本轮交付范围"), body.index("下一步（需人工授权）"))
            self.assertIn("辅助选项可作为测试条件", body)
            self.assertNotIn("本轮交付范围", self.issue(result_only=True))
            self.assertNotIn("--private", body)
            self.assertNotIn("原请求提及的选项", self.issue(result_only=True))

    def test_only_report_leaves_workspace(self):
        env = SimpleNamespace(container_id="a"*64, config=SimpleNamespace(executable="docker"))
        with tempfile.TemporaryDirectory() as tmp, patch.object(mining.subprocess, "run") as run:
            dest = Path(tmp) / "submission.tar.gz"
            run.return_value.stdout = b"x" * (mining.MAX_REPORT_BYTES + 1)
            with self.assertRaises(ValueError):
                mining.export_report(env, dest)
            run.return_value.stdout = report().encode()
            mining.export_report(env, dest)
            self.assertNotIn("tar ", run.call_args.args[0][-1])
            self.assertEqual(mining.read_report(dest.parent), report().encode())
            self.assertFalse(dest.exists())

    def test_large_legacy_submission(self):
        instance = "chmln__sd.87d1ba5"
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / instance
            folder.mkdir()
            dest = folder / "submission.tar.gz"
            with tarfile.open(dest, "w:gz") as archive:
                for name, data in [("executable", os.urandom(6*1024**2)), ("./"+mining.REPORT, report().encode())]:
                    member = tarfile.TarInfo(name)
                    member.size = len(data)
                    archive.addfile(member, io.BytesIO(data))
            self.assertGreater(dest.stat().st_size, 5*1024**2)
            self.assertEqual(mining.read_report(folder), report().encode())
            traj = json.dumps({"instance_id":instance, "info":{"exit_status":"Submitted"}, "messages":[
                {"role":"assistant","extra":{"actions":[{"tool_call_id":"t","command":"./executable file # OBS-7"}]}},
                {"role":"tool","tool_call_id":"t","extra":{"returncode":0},"content":"json.x = 1;"}]})
            (root / "official-trajectory.json").write_text(traj)
            (folder / f"{instance}.traj.json").write_text(traj)
            before = mining.issue_from_result(instance, root)
            issue = json.dumps(before, ensure_ascii=False, separators=(",", ":")).encode()
            (root / "issue.json").write_bytes(issue)
            (root / "official-pipeline.json").write_text(json.dumps({
                "instance":instance, "issue_sha256":hashlib.sha256(issue).hexdigest()}))
            (root / "publication.json").write_text("{}")
            with self.assertRaises(ValueError):
                mining.compact_published(root)
            self.assertTrue(dest.exists())
            (root / "publication.json").write_text('{"status":"created","number":1}')
            mining.compact_published(root)
            self.assertFalse(dest.exists())
            self.assertFalse((folder / "executable").exists())
            self.assertEqual(mining.issue_from_result(instance, root), before)
            self.assertEqual(mining.read_report(folder), report().encode())

    def test_cache_ownership(self):
        ref, identity = "programbench/sample:v6", "sha256:"+"b"*64
        with patch.object(mining.subprocess, "check_output") as check, patch.object(mining.subprocess, "run") as run:
            check.side_effect = [identity, identity]
            self.assertEqual(mining.acquire_reference(ref), (identity, False))
            run.assert_not_called()
            check.side_effect = ["", identity]
            self.assertEqual(mining.acquire_reference(ref), (identity, True))
            self.assertEqual(run.call_args.args[0], ["docker", "pull", "--quiet", ref])
            run.reset_mock()
            info = json.dumps([{"RepoTags":[ref]}])
            check.side_effect = [info, "another-user", json.dumps([{"RepoTags":[ref,"other"]}]), info, ""]
            mining.release_reference(ref, identity)
            mining.release_reference(ref, identity)
            run.assert_not_called()
            mining.release_reference(ref, identity)
            self.assertEqual(run.call_args.args[0], ["docker", "image", "rm", "--no-prune", identity])

    def issue(self, text=None, commands=("./executable file # OBS-7",), result_only=False,
              call_id="t", output="json.x = 1;"):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp) / "sample"
            folder.mkdir()
            messages = []
            for command in commands:
                messages.extend([
                    {"role": "assistant", "extra": {"actions": [{"tool_call_id": "t", "command": command}]}},
                    {"role": "tool", "tool_call_id": call_id, "extra": {"returncode": 0}, "content": output},
                ])
            (folder / "sample.traj.json").write_text(json.dumps({
                "instance_id": "sample", "info": {"exit_status": "Submitted"}, "messages": messages,
            }), encoding="utf-8")
            data = (report() if text is None else text).encode()
            with tarfile.open(folder / "submission.tar.gz", "w:gz") as archive:
                member = tarfile.TarInfo(mining.REPORT)
                member.size = len(data)
                archive.addfile(member, io.BytesIO(data))
            issue = mining.issue_from_result("sample", tmp, result_only=result_only)
            expected = not result_only and mining.os.environ.get("MINING_SKIP_SPEC_HANDOFF") != "1"
            suffix = "：请仅就已验证范围编写规格并提交评审 PR" if expected else ""
            self.assertEqual(issue["title"], "sample 实测需求报告" + suffix)
            self.assertEqual("不阻塞已验证部分的评审" in issue["body"], expected)
            self.assertNotIn("Spec Agent", issue["body"])
            self.assertEqual("下一步（需人工授权）：请对照仓库已有规格" in issue["body"], expected)
            if expected:
                self.assertIn("若直接影响本次核心行为的实测证据冲突或不足", issue["body"])
            return issue["body"]

    def test_body_first_and_audited_appendix(self):
        from unittest.mock import patch
        with patch.dict(mining.os.environ, MINING_SKIP_SPEC_HANDOFF="1"):
            self.assertNotIn("提交评审 PR", self.issue())
            self.assertIn("不提交 PR", self.issue())
        body = self.issue()
        main, appendix = body.split("<details>")
        self.assertTrue(main.startswith("## 1. 程序定位"))
        self.assertNotIn("$ ./executable", main)
        self.assertIn("OBS-7", appendix)
        self.assertIn("json.x = 1;", appendix)
        self.assertTrue(appendix.endswith("</details>"))
        self.assertNotIn("提交评审 PR", self.issue(result_only=True))

    def test_missing_empty_reordered_and_stuffed_headings(self):
        self.assertEqual(self.issue("# gron 需求挖掘报告\n\n" + report()), self.issue())
        with self.assertRaises(ValueError):
            self.issue("# 标题\n额外正文\n" + report())
        for bad in ["只有命令和结论", report().replace("让人按行搜索 JSON 字段。", ""),
                    report().replace("## 2.", "## 3."), "```\n" + report() + "\n```"]:
            with self.subTest(bad=bad[:30]), self.assertRaises(ValueError):
                self.issue(bad)

    def test_table_is_required_and_status_cannot_be_invented(self):
        for bad in [TABLE.splitlines()[0], TABLE.replace("已实测", "大概支持"),
                    TABLE.replace("反向 | -u |", "反向 |"), TABLE.replace("---", "x")]:
            with self.subTest(bad=bad[:30]), self.assertRaises(ValueError):
                self.issue(report().replace(TABLE, bad))

    def test_literal_pipe_and_coverage_qualification_are_valid_markdown(self):
        valid = report().replace("文件 |", r"`FILE\|-` |").replace("仅文档声明 |", "仅文档声明（未执行） |")
        self.assertTrue(self.issue(valid).startswith(valid))
        self.assertTrue(self.issue(valid.replace(r"FILE\|-", "FILE|-")).startswith(valid))
        with self.assertRaises(ValueError):
            self.issue(valid.replace("[实测 OBS-7]", "[实测 OBS-7；另见 OBS-999]"))

    def test_reject_numbered_compound_before_execution(self):
        for command in ["printf hi; cd /workspace && ./executable x # OBS-4",
                        "./executable x | cat # OBS-2", "cat /tmp/out # OBS-2\n"]:
            self.assertTrue(mining.invalid_probe(command))
        for command in ["printf hello > /tmp/x", "./executable -p a b /tmp/x # OBS-4",
                        "cat <<'EOF' > report\n./executable x # OBS-2\nEOF"]:
            self.assertFalse(mining.invalid_probe(command))

    def test_stdin_fixture_is_a_direct_invocation(self):
        cmd = "./executable -F '.' '-' < /tmp/sd_dot.txt # OBS-7"
        self.assertIn(cmd, self.issue(commands=(cmd,)))
        for invalid in ("echo ./executable < x", "./executable < x | cat", "./executable < x; true",
                        "./executable < $(echo x)", "./executable < x < y", "./executable << x",
                        "./executable < ../x", "./executable\necho x < x"):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                self.issue(commands=(invalid + " # OBS-7",))

    def test_unaudited_and_duplicate_ids(self):
        for calls in [("echo ./executable # OBS-7",), ("./executable --help # OBS-3",),
                      ("./executable a # OBS-7", "./executable b # OBS-7"),
                      ("./executable x | cat # OBS-7",)]:
            with self.subTest(calls=calls), self.assertRaises(ValueError):
                self.issue(commands=calls)
        with self.assertRaises(ValueError):
            self.issue(call_id="different")

    def test_budget_preserves_body_and_shares_appendix_between_probes(self):
        help_probe = "./executable --help # OBS-2"
        repeated = self.issue(commands=("cd /workspace && " + help_probe, help_probe, "./executable file # OBS-7"))
        self.assertEqual(repeated.count("**OBS-2**"), 1)
        body = self.issue(commands=("./executable --help # OBS-2", "./executable file # OBS-7"),
                          output="文" * 20000)
        self.assertLessEqual(len(body.encode()), mining.MAX_ISSUE_BODY_BYTES)
        self.assertTrue(body.startswith(report()))
        self.assertIn("**OBS-2**", body)
        self.assertIn("**OBS-7**", body)
        self.assertIn("节选", body)

    def test_image_tag_mismatch_fails_closed(self):
        with patch.object(mining.subprocess, "run") as run:
            run.return_value.stdout = "sha256:" + "a"*64 + " unexpected:tag"
            with self.assertRaisesRegex(ValueError, "身份"):
                mining.actual_image("c", "required:tag", {})

    def test_sensitive_trajectory_is_not_exported(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "x").mkdir()
            (root / "x/x.traj.json").write_text('{"message":"fixture-secret-only"}')
            with self.assertRaisesRegex(ValueError, "敏感"):
                mining.preserve_trajectory("x", root, {"TEST_API_KEY": "fixture-secret-only"})
            self.assertFalse((root / "official-trajectory.json").exists())
