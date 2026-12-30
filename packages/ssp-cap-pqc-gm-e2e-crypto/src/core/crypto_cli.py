from __future__ import annotations
import base64
import json
import os
import sys

from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives import serialization

from sip_protocol.crypto.argon2 import hash_psk
from sip_protocol.crypto.hkdf import hkdf
from sip_protocol.crypto.hybrid_kem import hybrid_shared_secret
from sip_protocol.crypto.mlkem import (
    decapsulate,
    encapsulate,
    generate_kem_keypair,
    parse_kem_public_key,
    serialize_kem_public_key,
    kem_parameters,
)
from sip_protocol.crypto.sm2 import SM2PrivateKey, SM2PublicKey
from sip_protocol.crypto.sm2_ciphertext import sm2_decrypt
from sip_protocol.crypto.suite import AEAD_KEY_LENGTH, SUITE_EN, SUITE_ZH, SUITE_EN_PQ, SUITE_EN_PQ_1024, validate_suite
from sip_protocol.crypto.xchacha20_poly1305 import encrypt_xchacha20_poly1305, decrypt_xchacha20_poly1305, generate_nonce
from sip_protocol.filetransfer.packer import pack_file
from sip_protocol.filetransfer.unpacker import unpack_file

b64e = lambda b: base64.b64encode(b).decode("ascii")
b64d = lambda s: base64.b64decode(s.encode("ascii"), validate=True)

def _check_base(p: str, base_dir: str) -> str:
    if not p or p.startswith("~"):
        raise ValueError(f"E_SANDBOX_VIOLATION: invalid path {p}")
    real_base = os.path.realpath(base_dir)
    cand = p if os.path.isabs(p) else os.path.join(real_base, p)
    if os.path.islink(cand):
        raise ValueError(f"E_SANDBOX_VIOLATION: symlink forbidden {p}")
    real_p = os.path.realpath(cand)
    if os.path.commonpath([real_base, real_p]) != real_base:
        raise ValueError(f"E_SANDBOX_VIOLATION: path escapes base_dir {p}")
    return real_p

def cmd_keygen(req):
    algo = str(req.get("algorithm") or "mlkem768").lower()
    if algo in ("mlkem768", "ml-kem-768", "en-pq"):
        priv, pub = generate_kem_keypair(SUITE_EN_PQ)
        return {"algorithm": "mlkem768", "public_key_b64": b64e(serialize_kem_public_key(pub)), "private_key_b64": b64e(priv.private_bytes_raw())}
    if algo in ("mlkem1024", "ml-kem-1024", "en-pq-1024"):
        priv, pub = generate_kem_keypair(SUITE_EN_PQ_1024)
        return {"algorithm": "mlkem1024", "public_key_b64": b64e(serialize_kem_public_key(pub)), "private_key_b64": b64e(priv.private_bytes_raw())}
    if algo in ("sm2", "zh"):
        priv = SM2PrivateKey.generate()
        pub = priv.public_key()
        return {"algorithm": "sm2", "public_key_b64": b64e(pub.public_bytes()), "private_key_b64": b64e(priv.private_bytes())}
    if algo in ("x25519", "en"):
        priv = X25519PrivateKey.generate()
        pub = priv.public_key()
        return {
            "algorithm": "x25519",
            "public_key_b64": b64e(pub.public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)),
            "private_key_b64": b64e(priv.private_bytes(serialization.Encoding.Raw, serialization.PrivateFormat.Raw, serialization.NoEncryption())),
        }
    raise ValueError(f"Unsupported algorithm: {algo}")

def _derive_envelope_key(suite: str, shared_secret: bytes, psk: str | None, psk_salt: bytes | None = None):
    if psk:
        psk_hash, salt = hash_psk(psk.encode("utf-8"), salt=psk_salt)
        ikm = shared_secret + psk_hash
    else:
        salt = b""
        ikm = shared_secret
    enc_key = hkdf(ikm, b"ssp-envelope-salt", b"ssp-envelope-v1", AEAD_KEY_LENGTH[suite], suite=suite)
    return enc_key, salt

def cmd_encrypt(req):
    suite = validate_suite(str(req.get("suite") or SUITE_EN_PQ))
    base_dir = req["base_dir"]
    pub_raw = b64d(req["recipient_public_key_b64"])
    psk = req.get("psk")

    if req.get("input_path"):
        in_abs = _check_base(req["input_path"], base_dir)
        plaintext = open(in_abs, "rb").read()
    elif req.get("plaintext_b64") is not None:
        plaintext = b64d(req["plaintext_b64"])
    else:
        raise ValueError("Either plaintext_b64 or input_path is required")

    if suite in (SUITE_EN_PQ, SUITE_EN_PQ_1024):
        pub = parse_kem_public_key(pub_raw, suite=suite)
        kem_ct, ss = encapsulate(pub)
        ephem_pub = b""
    elif suite == SUITE_ZH:
        pub = SM2PublicKey.from_public_bytes(pub_raw)
        ephem = SM2PrivateKey.generate()
        ephem_pub = ephem.public_key().public_bytes()
        ss = ephem.exchange(pub)
        # Also authenticate via SM2 C1C3C2 envelope for small payloads if requested, or AEAD SM4-GCM
        kem_ct = b""
    else:
        pub = X25519PublicKey.from_public_bytes(pub_raw)
        ephem = X25519PrivateKey.generate()
        ephem_pub = ephem.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
        ss = ephem.exchange(pub)
        kem_ct = b""

    enc_key, psk_salt = _derive_envelope_key(suite, ss, psk)
    nonce = generate_nonce()
    aad = f"ssp-envelope:{suite}".encode("utf-8")
    ct, tag = encrypt_xchacha20_poly1305(enc_key, plaintext, nonce, aad, suite=suite)

    env = {
        "version": 1,
        "suite": suite,
        "kem_ct_b64": b64e(kem_ct),
        "ephem_pub_b64": b64e(ephem_pub),
        "psk_salt_b64": b64e(psk_salt),
        "nonce_b64": b64e(nonce),
        "ciphertext_b64": b64e(ct),
        "tag_b64": b64e(tag),
    }
    env_bytes = json.dumps(env, separators=(",", ":")).encode("utf-8")
    out_env_rel = None
    if req.get("out_envelope_path"):
        out_abs = _check_base(req["out_envelope_path"], base_dir)
        os.makedirs(os.path.dirname(out_abs), exist_ok=True)
        with open(out_abs, "wb") as f:
            f.write(env_bytes)
        out_env_rel = os.path.relpath(out_abs, os.path.realpath(base_dir))
    return {"suite": suite, "envelope_b64": b64e(env_bytes), "out_envelope_path": out_env_rel, "psk_salt_b64": b64e(psk_salt)}

def cmd_decrypt(req):
    base_dir = req["base_dir"]
    priv_raw = b64d(req["recipient_private_key_b64"])
    psk = req.get("psk")
    if req.get("envelope_path"):
        env_abs = _check_base(req["envelope_path"], base_dir)
        env_bytes = open(env_abs, "rb").read()
    elif req.get("envelope_b64"):
        env_bytes = b64d(req["envelope_b64"])
    else:
        raise ValueError("Either envelope_b64 or envelope_path is required")

    try:
        env = json.loads(env_bytes.decode("utf-8"))
    except Exception as e:
        raise ValueError(f"Malformed or truncated envelope: {e}")

    suite = validate_suite(env.get("suite", ""))
    if suite in (SUITE_EN_PQ, SUITE_EN_PQ_1024):
        params = kem_parameters(suite)
        priv = params.private_key.from_seed_bytes(priv_raw)
        kem_ct = b64d(env["kem_ct_b64"])
        if len(kem_ct) != params.ciphertext_length:
            raise ValueError("Invalid ML-KEM ciphertext length")
        ss = decapsulate(priv, kem_ct)
    elif suite == SUITE_ZH:
        priv = SM2PrivateKey.from_private_bytes(priv_raw)
        ephem_pub = SM2PublicKey.from_public_bytes(b64d(env["ephem_pub_b64"]))
        ss = priv.exchange(ephem_pub)
    else:
        priv = X25519PrivateKey.from_private_bytes(priv_raw)
        ephem_pub = X25519PublicKey.from_public_bytes(b64d(env["ephem_pub_b64"]))
        ss = priv.exchange(ephem_pub)

    psk_salt = b64d(env["psk_salt_b64"]) if env.get("psk_salt_b64") else None
    enc_key, _ = _derive_envelope_key(suite, ss, psk, psk_salt=psk_salt)
    nonce = b64d(env["nonce_b64"])
    ct = b64d(env["ciphertext_b64"])
    tag = b64d(env["tag_b64"])
    aad = f"ssp-envelope:{suite}".encode("utf-8")
    plaintext = decrypt_xchacha20_poly1305(enc_key, ct, nonce, tag, aad, suite=suite)

    out_rel = None
    if req.get("out_path"):
        out_abs = _check_base(req["out_path"], base_dir)
        os.makedirs(os.path.dirname(out_abs), exist_ok=True)
        with open(out_abs, "wb") as f:
            f.write(plaintext)
        out_rel = os.path.relpath(out_abs, os.path.realpath(base_dir))
    return {"suite": suite, "plaintext_b64": b64e(plaintext), "size_bytes": len(plaintext), "out_path": out_rel}

def main():
    req = json.loads(sys.stdin.read())
    action = req.get("action")
    try:
        if action == "keygen":
            out = cmd_keygen(req)
        elif action == "encrypt":
            out = cmd_encrypt(req)
        elif action == "decrypt":
            out = cmd_decrypt(req)
        else:
            raise ValueError(f"Unknown action: {action}")
        print(json.dumps({"ok": True, **out}, ensure_ascii=False))
        return 0
    except Exception as e:
        print(json.dumps({"ok": False, "code": "E_CRYPTO_ERROR", "error": f"{type(e).__name__}: {e}"}, ensure_ascii=False))
        return 1

if __name__ == "__main__":
    raise SystemExit(main())
