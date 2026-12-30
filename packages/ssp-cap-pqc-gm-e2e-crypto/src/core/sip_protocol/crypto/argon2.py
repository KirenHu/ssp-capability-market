"""
PSK哈希模块
实现基于Argon2id的PSK哈希（无默认固定盐，缺失时强制生成 16 字节密码学随机盐）
"""

import os
from typing import Optional
from argon2 import low_level


def hash_psk(psk: bytes, salt: Optional[bytes] = None) -> tuple[bytes, bytes]:
    """
    哈希PSK（Argon2id）

    Args:
        psk: 预共享密钥（任意长度）
        salt: 盐（可选，为 None 时自动调用 os.urandom(16) 生成随机盐）

    Returns:
        Tuple[bytes, bytes]: (psk_hash, salt)
    """
    if salt is None:
        salt = os.urandom(16)

    psk_hash = low_level.hash_secret_raw(
        secret=psk,
        salt=salt,
        time_cost=3,
        memory_cost=65536,
        parallelism=4,
        hash_len=32,
        type=low_level.Type.ID,
    )

    return psk_hash, salt
