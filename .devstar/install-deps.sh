#!/bin/sh
set -eu
pip=$1
shift
# Use one HTTPS index at a time. A lagging mirror must not mask a missing pin.
case "$MINING_INDEX_URL" in https://*) ;; *) exit 2 ;; esac
for index in "$MINING_INDEX_URL" https://mirrors.aliyun.com/pypi/simple https://pypi.org/simple; do
    if "$pip" --isolated --disable-pip-version-check install --index-url "$index" \
        --timeout 30 --retries 2 "$@"; then
        exit 0
    fi
done
exit 1
