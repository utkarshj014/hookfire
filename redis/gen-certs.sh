#!/usr/bin/env bash
set -euo pipefail

# Generates a free self-signed CA and server certificate for Redis TLS.
# Usage: ./redis/gen-certs.sh [EC2_PUBLIC_IP_OR_DOMAIN]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CERT_DIR="${SCRIPT_DIR}/certs"
EXTRA_HOST="${1:-}"

mkdir -p "${CERT_DIR}"

SAN="DNS:redis,DNS:localhost,IP:127.0.0.1"
if [[ -n "${EXTRA_HOST}" ]]; then
  if [[ "${EXTRA_HOST}" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    SAN="${SAN},IP:${EXTRA_HOST}"
  else
    SAN="${SAN},DNS:${EXTRA_HOST}"
  fi
fi

# 1. Generate Certificate Authority (valid 10 years)
openssl genrsa -out "${CERT_DIR}/ca.key" 4096
openssl req -x509 -new -nodes -sha256 \
  -key "${CERT_DIR}/ca.key" \
  -days 3650 \
  -subj "/CN=Hookfire-Redis-CA" \
  -out "${CERT_DIR}/ca.crt"

# 2. Generate Redis server key and CSR
openssl genrsa -out "${CERT_DIR}/redis.key" 2048
openssl req -new \
  -key "${CERT_DIR}/redis.key" \
  -subj "/CN=redis" \
  -out "${CERT_DIR}/redis.csr"

# 3. Sign server certificate with Subject Alternative Names
EXT_FILE="$(mktemp)"
cat > "${EXT_FILE}" <<EOF
subjectAltName=${SAN}
extendedKeyUsage=serverAuth
EOF

openssl x509 -req -sha256 \
  -in "${CERT_DIR}/redis.csr" \
  -CA "${CERT_DIR}/ca.crt" \
  -CAkey "${CERT_DIR}/ca.key" \
  -CAcreateserial \
  -days 1825 \
  -extfile "${EXT_FILE}" \
  -out "${CERT_DIR}/redis.crt"

rm -f "${CERT_DIR}/redis.csr" "${CERT_DIR}/ca.srl" "${EXT_FILE}"

# Keep CA signing key owner-only; restrict server key to UID 999 (redis in Alpine) when run as root.
chmod 600 "${CERT_DIR}/ca.key"
chmod 644 "${CERT_DIR}/ca.crt" "${CERT_DIR}/redis.crt"
if [[ "$(id -u)" -eq 0 ]]; then
  chown 999:999 "${CERT_DIR}/redis.key"
  chmod 600 "${CERT_DIR}/redis.key"
else
  chmod 644 "${CERT_DIR}/redis.key"
  echo "Note: Run 'sudo chown 999:999 ${CERT_DIR}/redis.key && sudo chmod 600 ${CERT_DIR}/redis.key' to lock down the private key."
fi

echo "Generated Redis TLS certificates in ${CERT_DIR} with SAN=${SAN}"
