#!/bin/sh
# Refuses a JUnit report from `bun test --reporter=junit` that holds a skipped
# testcase, or that holds no testcase at all: a skipped proof is not a pass,
# and neither is a missing or empty report (bun writes no report for a run
# that collected no test). The macOS launcher job in voice-launcher.yml runs it on the
# report of its proof step; test/junit-no-skips.test.ts runs it on reports
# that bun writes in the Linux unit suite.
#
# Usage: scripts/junit-no-skips.sh <report.xml>
# Exit 0: at least one testcase and none skipped. Exit 1: a refusal, with a
# GitHub ::error line on stdout. Exit 2: a usage error.
set -eu

if [ "$#" -ne 1 ]; then
	echo "usage: junit-no-skips.sh <report.xml>" >&2
	exit 2
fi
report=$1

if [ ! -f "$report" ]; then
	echo "::error::JUNIT_REPORT_MISSING: no JUnit report at $report; a run that wrote no report is not a pass"
	exit 1
fi
if ! grep -q '<testcase' "$report"; then
	echo "::error::JUNIT_NO_TESTCASES: the JUnit report at $report holds no testcase; an empty report is not a pass"
	exit 1
fi
if grep -q '<skipped' "$report"; then
	echo "::error::a launcher proof was skipped; a skipped proof is not a pass"
	grep -B1 '<skipped' "$report"
	exit 1
fi
