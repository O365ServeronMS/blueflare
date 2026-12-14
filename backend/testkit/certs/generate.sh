#!/usr/bin/env bash
# TEST-ONLY certificate authority and server certificate for backend/testkit/fakeUpstream.js.
#
# The private keys in this directory are public on purpose (the repo is public): they sign
# nothing but the in-process fake upstream the tests start on 127.0.0.1 / ::1. Nothing in
# production trusts ca.pem; tests hand it to spawned processes via NODE_EXTRA_CA_CERTS only.
#
# Regenerate (valid until ~2126, so normally never):  backend/testkit/certs/generate.sh
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
days=36500
openssl ecparam -name prime256v1 -genkey -noout -out ca-key.pem
openssl req -x509 -new -key ca-key.pem -sha256 -days "$days" -subj '/CN=blueflare test-only CA' \
  -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' -out ca.pem
openssl ecparam -name prime256v1 -genkey -noout -out server-key.pem
openssl req -new -key server-key.pem -subj '/CN=localhost' -out server.csr
printf '%s\n' 'basicConstraints=critical,CA:FALSE' 'keyUsage=critical,digitalSignature' \
  'extendedKeyUsage=serverAuth' 'subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1' > server.ext
openssl x509 -req -in server.csr -CA ca.pem -CAkey ca-key.pem -set_serial 0x0b1eF1a2e -sha256 \
  -days "$days" -extfile server.ext -out server.pem
rm -f server.csr server.ext
