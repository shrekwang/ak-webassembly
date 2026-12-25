#pragma once

#include "pal.h"

extern const pal_t wasm_pal;
int browser_tls_init(const unsigned char *pem, size_t length);
void browser_attach(void *config);
void browser_tls_free(void);
