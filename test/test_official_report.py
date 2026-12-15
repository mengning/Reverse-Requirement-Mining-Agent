import io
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


def report():
    parts = ["让人按行搜索 JSON 字段。", TABLE, "本例给出一行路径 [实测 OBS-7]。",
             "还没确认终端着色。", "只将此例交给规格维护。"]
    return "\n\n".join(f"## {n}. {title}\n\n{text}"
                       for n, (title, text) in enumerate(zip(mining.SECTIONS, parts), 1))


class ReportTest(unittest.TestCase):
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
            return mining.issue_from_result("sample", tmp, result_only=result_only)["body"]

    def test_body_first_and_audited_appendix(self):
        body = self.issue()
        main, appendix = body.split("<details>")
        self.assertTrue(main.startswith("## 1. 程序定位"))
        self.assertNotIn("$ ./executable", main)
        self.assertIn("OBS-7", appendix)
        self.assertIn("json.x = 1;", appendix)
        self.assertTrue(appendix.endswith("</details>"))
        self.assertNotIn("提交评审 PR", self.issue(result_only=True))

    def test_missing_empty_reordered_and_stuffed_headings(self):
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
