#!/bin/sh
set -eu
cd "$(dirname "$0")"
sdk=deps/agentic-kit
revision=4a74455f6ed1c105b654421256d48a6802430b29
if [ ! -d "$sdk/.git" ]; then
    git clone --no-checkout https://github.com/tuya/agentic-kit.git "$sdk"
fi
if ! git -C "$sdk" cat-file -e "$revision^{commit}" 2>/dev/null; then
    git -C "$sdk" fetch origin "$revision"
fi
git -C "$sdk" checkout --detach "$revision"
# Only the nested dependencies used by the browser build, not CMock.
git -C "$sdk" submodule update --init --depth 1 --jobs 4 -- third_party
git -C "$sdk/third_party/mbedtls" submodule update --init --depth 1 -- framework
git -C "$sdk/third_party/coreHTTP" submodule update --init --depth 1 -- source/dependency/3rdparty/llhttp
