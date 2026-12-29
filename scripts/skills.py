"""Sync or check the skill bundles using Python 3."""
import argparse
import filecmp
import re
import shutil
from pathlib import Path

root = Path(__file__).resolve().parents[1]
source = root / ".agents/skills"
mirror = root / ".claude/skills"
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--sync", action="store_true", help="copy canonical files to the mirror")
args = parser.parse_args()
errors = []

def files(directory):
    return {p.relative_to(directory) for p in directory.rglob("*") if p.is_file()}

guide = (root / "SKILL.md").read_text(encoding="utf-8")
for target in re.findall(r"https://raw.githubusercontent\.com/LambdaTest/embody/main/([^\s)]+)", guide):
    if not (root / target).is_file():
        errors.append(f"Missing global skill reference {target}")

def connect_example(markdown):
    blocks = re.findall(r"^```js\n(.*?)^```$", markdown, re.MULTILINE | re.DOTALL)
    examples = [block for block in blocks if "chromium.connectOverCDP(" in block]
    if len(examples) != 1:
        raise SystemExit("Expected one Playwright connect example in each browser guide")
    return examples[0]


browser = (source / "embody-browser/SKILL.md").read_text(encoding="utf-8")
if connect_example(guide) != connect_example(browser):
    errors.append("Playwright connect examples differ in SKILL.md and .agents/skills/embody-browser/SKILL.md")

workflow = (root / "examples/github-actions/embody-check.yml").read_text(encoding="utf-8")
if f"```yaml\n{workflow}```" not in (root / "README.md").read_text(encoding="utf-8"):
    errors.append("The workflow in README.md differs from examples/github-actions/embody-check.yml")

canonical = files(source)
if not canonical:
    raise SystemExit("Missing source skills")
for path in sorted(canonical):
    src = source / path
    dst = mirror / path
    if args.sync:
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, dst)
        shutil.copymode(src, dst)
    if not dst.is_file() or not filecmp.cmp(src, dst, shallow=False):
        errors.append(f"Missing or changed mirror file {path}")
    if src.suffix == ".md":
        for link in re.findall(r"\]\(([^)]+)\)", src.read_text(encoding="utf-8")):
            target = link.split("#")[0]
            if target and ":" not in target and not (src.parent / target).is_file():
                errors.append(f"Broken link in {path} to {target}")
for path in sorted(files(mirror) - canonical):
    errors.append(f"Remove stale mirror file {path}")
if errors:
    raise SystemExit("\n".join(errors))
print("Skill mirrors and local links match")
