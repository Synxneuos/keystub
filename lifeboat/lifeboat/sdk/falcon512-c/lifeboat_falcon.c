/*
 * Lifeboat: Falcon-512 key generation from a seed, and signing in the
 * padded 666-byte format, on top of the PQClean Falcon-512 "clean"
 * implementation (MIT, see LICENSE in this folder).
 *
 * Key generation is PQClean's crypto_sign_keypair with the 48 random seed
 * bytes passed in instead of read from the OS, so the same seed always
 * gives the same key pair. Signing is PQClean's do_sign with the nonce and
 * sampler seed passed in, encoding into the padded size (as the
 * Falcon-padded variant does): if the compressed signature does not fit,
 * the caller retries with fresh randomness.
 */
#include <stddef.h>
#include <string.h>

#include "api.h"
#include "inner.h"

#define NONCELEN 40
#define PADDED_SIG_LEN 666
#define SKLEN PQCLEAN_FALCON512_CLEAN_CRYPTO_SECRETKEYBYTES
#define PKLEN PQCLEAN_FALCON512_CLEAN_CRYPTO_PUBLICKEYBYTES

int lifeboat_falcon512_keypair(const uint8_t seed[48], uint8_t pk[PKLEN], uint8_t sk[SKLEN]) {
    union {
        uint8_t b[FALCON_KEYGEN_TEMP_9];
        uint64_t dummy_u64;
        fpr dummy_fpr;
    } tmp;
    int8_t f[512], g[512], F[512];
    uint16_t h[512];
    inner_shake256_context rng;
    size_t u, v;

    inner_shake256_init(&rng);
    inner_shake256_inject(&rng, seed, 48);
    inner_shake256_flip(&rng);
    PQCLEAN_FALCON512_CLEAN_keygen(&rng, f, g, F, NULL, h, 9, tmp.b);
    inner_shake256_ctx_release(&rng);

    sk[0] = 0x50 + 9;
    u = 1;
    v = PQCLEAN_FALCON512_CLEAN_trim_i8_encode(sk + u, SKLEN - u, f, 9,
            PQCLEAN_FALCON512_CLEAN_max_fg_bits[9]);
    if (v == 0) {
        return -1;
    }
    u += v;
    v = PQCLEAN_FALCON512_CLEAN_trim_i8_encode(sk + u, SKLEN - u, g, 9,
            PQCLEAN_FALCON512_CLEAN_max_fg_bits[9]);
    if (v == 0) {
        return -1;
    }
    u += v;
    v = PQCLEAN_FALCON512_CLEAN_trim_i8_encode(sk + u, SKLEN - u, F, 9,
            PQCLEAN_FALCON512_CLEAN_max_FG_bits[9]);
    if (v == 0) {
        return -1;
    }
    u += v;
    if (u != SKLEN) {
        return -1;
    }

    pk[0] = 0x00 + 9;
    v = PQCLEAN_FALCON512_CLEAN_modq_encode(pk + 1, PKLEN - 1, h, 9);
    if (v != PKLEN - 1) {
        return -1;
    }
    return 0;
}

/*
 * Returns 0 on success (sig holds 0x39 || nonce || compressed s2, zero
 * padded to 666 bytes), 1 if the signature did not fit (retry with fresh
 * nonce and seed), -1 on a malformed key.
 */
int lifeboat_falcon512_sign(uint8_t sig[PADDED_SIG_LEN],
                            const uint8_t *m, size_t mlen,
                            const uint8_t sk[SKLEN],
                            const uint8_t nonce[NONCELEN],
                            const uint8_t seed[48]) {
    union {
        uint8_t b[72 * 512];
        uint64_t dummy_u64;
        fpr dummy_fpr;
    } tmp;
    int8_t f[512], g[512], F[512], G[512];
    struct {
        int16_t sig[512];
        uint16_t hm[512];
    } r;
    inner_shake256_context sc;
    size_t u, v;

    if (sk[0] != 0x50 + 9) {
        return -1;
    }
    u = 1;
    v = PQCLEAN_FALCON512_CLEAN_trim_i8_decode(f, 9,
            PQCLEAN_FALCON512_CLEAN_max_fg_bits[9], sk + u, SKLEN - u);
    if (v == 0) {
        return -1;
    }
    u += v;
    v = PQCLEAN_FALCON512_CLEAN_trim_i8_decode(g, 9,
            PQCLEAN_FALCON512_CLEAN_max_fg_bits[9], sk + u, SKLEN - u);
    if (v == 0) {
        return -1;
    }
    u += v;
    v = PQCLEAN_FALCON512_CLEAN_trim_i8_decode(F, 9,
            PQCLEAN_FALCON512_CLEAN_max_FG_bits[9], sk + u, SKLEN - u);
    if (v == 0) {
        return -1;
    }
    u += v;
    if (u != SKLEN) {
        return -1;
    }
    if (!PQCLEAN_FALCON512_CLEAN_complete_private(G, f, g, F, 9, tmp.b)) {
        return -1;
    }

    inner_shake256_init(&sc);
    inner_shake256_inject(&sc, nonce, NONCELEN);
    inner_shake256_inject(&sc, m, mlen);
    inner_shake256_flip(&sc);
    PQCLEAN_FALCON512_CLEAN_hash_to_point_ct(&sc, r.hm, 9, tmp.b);
    inner_shake256_ctx_release(&sc);

    inner_shake256_init(&sc);
    inner_shake256_inject(&sc, seed, 48);
    inner_shake256_flip(&sc);
    PQCLEAN_FALCON512_CLEAN_sign_dyn(r.sig, &sc, f, g, F, G, r.hm, 9, tmp.b);
    inner_shake256_ctx_release(&sc);

    memset(sig, 0, PADDED_SIG_LEN);
    sig[0] = 0x30 + 9;
    memcpy(sig + 1, nonce, NONCELEN);
    v = PQCLEAN_FALCON512_CLEAN_comp_encode(sig + 1 + NONCELEN,
            PADDED_SIG_LEN - 1 - NONCELEN, r.sig, 9);
    if (v == 0) {
        memset(sig, 0, PADDED_SIG_LEN);
        return 1;
    }
    return 0;
}
