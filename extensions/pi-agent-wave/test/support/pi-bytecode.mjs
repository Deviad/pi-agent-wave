// Real Pi shell backend, invoked by the offline ACPX double inside AgentFS.
import { createBashTool } from "@earendil-works/pi-coding-agent";

const shell = createBashTool(process.cwd());
const mode = process.argv[2];
const discard = mode === "discard" || mode === "mixed" ? "unset PYTHONDONTWRITEBYTECODE PYTHONPYCACHEPREFIX" :
	mode === "redirect" ? "unset PYTHONDONTWRITEBYTECODE" : "";
await shell.execute("bytecode", { command: `set -eu
printf '# owned edit\\n' >> screen.py
test "$PYTHONDONTWRITEBYTECODE" = 1
test "$PYTEST_ADDOPTS" = '-p no:cacheprovider'
${discard}
"$PROBE_PYTHON" -c 'import sys, module; print(sys.dont_write_bytecode, bool(sys.pycache_prefix))' > "$COVERAGE_XML.flags"
"$PROBE_PYTHON" -m pytest -q test_answer.py > "$COVERAGE_XML.pytest.log" 2>&1` });
