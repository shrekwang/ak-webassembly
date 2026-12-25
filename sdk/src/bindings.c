#include "browser.h"
#include "iot_client.h"
#include "tuya_ai.h"
#include "cJSON.h"
#include "mbedtls/base64.h"
#include "mbedtls/platform_util.h"
#include <emscripten.h>
#include <stdatomic.h>
#include <string.h>

// One WebAssembly instance per connection attempt. Only the owner may tear it down.
static iot_client_t *iot;
static tai_ctx_t *rtc;
static void *storage;
static atomic_bool disconnected;
static atomic_bool replying;
static struct {
    char host[256], sni[256], client[256], agent[256], local[32];
    uint16_t port;
    uint32_t code;
    uint64_t tag;
} session;

// Single input slot shared by the serialized owner calls, not the tunnel.
static unsigned char input[65537];
EMSCRIPTEN_KEEPALIVE unsigned char *browser_input(void) { return input; }

EMSCRIPTEN_KEEPALIVE int browser_init(size_t len)
{
    if (len >= sizeof(input)) return 1;
    input[len] = 0;
    if (browser_tls_init(input, len) || iot_init(&wasm_pal) != OPRT_OK) return 1;
    return 0;
}

EMSCRIPTEN_KEEPALIVE int browser_iot(int region)
{
    iot_client_config_t cfg = {
        .env = PROD, .region = (iot_region_t)region,
        .mqtt_disable_auto_connect = true, .skip_version_report = true,
        .cert_bundle_attach = browser_attach,
    };
    memcpy(cfg.devid, input, 32);
    memcpy(cfg.secret_key, input + 32, 32);
    memcpy(cfg.local_key, input + 64, 32);
    mbedtls_platform_zeroize(input, 96);
    if (region >= AY && region <= SG && cfg.devid[0] && !cfg.devid[31] &&
        !cfg.secret_key[31] && !cfg.local_key[31] &&
        strlen(cfg.secret_key) >= 16 && strlen(cfg.local_key) >= 16) {
        iot = iot_client_init(&cfg);
        if (iot) memcpy(session.local, cfg.local_key, sizeof(session.local));
    }
    mbedtls_platform_zeroize(&cfg, sizeof(cfg));
    return iot ? 0 : 2;
}

EM_JS(int, approve_route, (const char *host, int port, const char *sni), {
    return self.transport.approve(UTF8ToString(host), port, UTF8ToString(sni));
});

static bool copy_string(char *out, size_t capacity, const cJSON *item)
{
    if (!cJSON_IsString(item)) return false;
    size_t len = strlen(item->valuestring);
    if (!len || len >= capacity) return false;
    memcpy(out, item->valuestring, len + 1);
    return true;
}

static bool unsigned_number(const cJSON *item, double max)
{
    return cJSON_IsNumber(item) && item->valuedouble >= 0 && item->valuedouble <= max &&
           (uint64_t)item->valuedouble == item->valuedouble;
}

static const cJSON *member(const cJSON *object, const char *key)
{
    return cJSON_GetObjectItemCaseSensitive(object, key);
}

static bool read_session(const cJSON *root)
{
    const cJSON *conn = member(root, "connect_conf");
    const cJSON *sess = member(root, "session_conf");
    const cJSON *hosts = member(conn, "hosts");
    const cJSON *domains = member(conn, "domains");
    const cJSON *port = member(conn, "ecc_tls_port");
    if (!port) port = member(conn, "tcpport");
    if (!cJSON_IsObject(conn) || !cJSON_IsObject(sess) ||
        !cJSON_IsArray(hosts) || !cJSON_IsArray(domains) ||
        !hosts->child || cJSON_GetArraySize(hosts) != cJSON_GetArraySize(domains) ||
        !copy_string(session.client, sizeof(session.client), member(conn, "derived_client_id")) ||
        !copy_string(session.agent, sizeof(session.agent), member(sess, "agentToken")) ||
        !unsigned_number(port, UINT16_MAX) || port->valuedouble == 0) return false;
    session.port = (uint16_t)port->valuedouble;

    const cJSON *biz = member(sess, "bizConfig");
    const cJSON *code = member(biz, "bizCode");
    const cJSON *tag = member(biz, "bizTag");
    if ((biz && !cJSON_IsObject(biz)) || (code && !unsigned_number(code, UINT32_MAX)) ||
        (tag && !unsigned_number(tag, 9007199254740991.0))) return false;
    // Zero selects the SDK's defaults (65537 / 119).
    if (code) session.code = (uint32_t)code->valuedouble;
    if (tag) session.tag = (uint64_t)tag->valuedouble;
    // Tuya rotates endpoints. Keep each address paired with its own TLS name.
    const cJSON *sni = domains->child;
    for (const cJSON *host = hosts->child; host; host = host->next, sni = sni->next) {
        if (!copy_string(session.host, sizeof(session.host), host) ||
            !copy_string(session.sni, sizeof(session.sni), sni)) return false;
        if (approve_route(session.host, session.port, session.sni)) return true;
    }
    session.port = 0;
    return true;
}

// Used for both the outer ATOP response and the decoded Session. cJSON
// represents keys and values as C strings and decodes invalid hex as NUL.
cJSON *browser_parse_json(const char *json)
{
    if (!json) return NULL;
    for (const char *p = json; *p; p++) {
        if (*p != '\\') continue;
        if (!*++p) return NULL;
        if (*p == 'u' && (strspn(p + 1, "0123456789abcdefABCDEF") < 4 ||
                          !strncmp(p + 1, "0000", 4))) return NULL;
    }
    return cJSON_ParseWithOpts(json, NULL, true);
}

static bool parse_token(char *token)
{
    size_t n = strlen(token);
    if (!n) return false;
    if (token[strspn(token, " \t\r\n")] != '{') {
        if (n % 4 || strpbrk(token, " \t\r\n") ||
            mbedtls_base64_decode(input, sizeof(input) - 1, &n, (unsigned char *)token, n) ||
            memchr(input, 0, n)) return false;
        input[n] = 0;
        token = (char *)input;
    }
    cJSON *root = browser_parse_json(token);
    bool ok = cJSON_IsObject(root) && read_session(root);
    cJSON_Delete(root);
    return ok;
}

EMSCRIPTEN_KEEPALIVE int browser_token(void)
{
    if (!iot) return 3;
    char token[4096] = {0};
    iot_atop_rejection_t rejection = {0};
    int rc = iot_client_get_session_token_ex(iot, NULL, token, sizeof(token), &rejection);
    iot_client_deinit(iot);
    iot = NULL;
    int result = 3;
    if (rc == OPRT_OK) {
        result = parse_token(token) ? (session.port ? 0 : 12) : 4;
    } else if (rc == OPRT_ATOP_BUSINESS_ERROR) {
        if (!strcmp(rejection.code, "GATEWAY_NOT_EXISTS")) result = 5;
        else if (!strcmp(rejection.code, "CHILD_PRIVACY_AGREEMENT_REQUIRED")) result = 6;
        else if (!strcmp(rejection.code, "ISSUE_TOKEN_FAILED")) result = 7;
    }
    mbedtls_platform_zeroize(&rejection, sizeof(rejection));
    mbedtls_platform_zeroize(token, sizeof(token));
    mbedtls_platform_zeroize(input, sizeof(input));
    return result;
}

EM_JS(void, deliver, (int kind, int flag, const char *bytes, size_t len), {
    // Copy out of the borrowed receive slice before returning to the SDK.
    self.transport.notify({kind, flag, bytes: HEAPU8.slice(bytes, bytes + len)});
});

static void on_text(tai_ctx_t *ctx, const tai_text_msg_t *msg, void *ud)
{
    if (replying && !disconnected) deliver(1, msg->stream_flag, msg->text, msg->len);
}

static void on_audio(tai_ctx_t *ctx, const tai_audio_msg_t *msg, void *ud)
{
    if (!replying || disconnected || !msg->len) return;
    if (msg->codec == TAI_AUDIO_PCM && msg->sample_rate == 16000)
        deliver(5, 0, (const char *)msg->data, msg->len);
    else if (msg->codec == TAI_AUDIO_OPUS && msg->len <= 1275)
        deliver(4, msg->frame_duration, (const char *)msg->data, msg->len);
    else
        deliver(6, 0, NULL, 0);
}

static void on_event(tai_ctx_t *ctx, const tai_event_msg_t *msg, void *ud)
{
    if (msg->event_type == TAI_EVT_END && atomic_exchange(&replying, false))
        deliver(2, 0, NULL, 0);
}

static void on_disconnect(tai_ctx_t *ctx, const tai_disconnect_msg_t *msg, void *ud)
{
    if (!atomic_exchange(&disconnected, true)) deliver(3, 0, NULL, 0);
}

EMSCRIPTEN_KEEPALIVE int browser_rtc(void)
{
    if (!session.port || storage) return 8;
    tai_config_t cfg = {
        .pal = &wasm_pal, .host = session.host, .port = session.port,
        .tls_sni = session.sni, .cert_bundle_attach = browser_attach,
        .device_id = session.client, .local_key = session.local,
        .agent_token = session.agent, .biz_code = session.code, .biz_tag = session.tag,
        .protocol_version = TAI_VER_21, .client_type = TAI_CLIENT_DEVICE,
        .sign_level = TAI_SIGN_HMAC_SHA256,
        .session_attrs_json = "{\"tts.order.supports\":[{\"format\":\"pcm\","
                              "\"sampleRate\":16000,\"bitDepth\":\"16\",\"channels\":1}]}",
        .event_user_data_json = "{\"sys.workflow\":\"asr-llm-tts\",\"asr.enableVad\":false,"
                                "\"tts.alternate\":false,\"processing.interrupt\":false}",
        .on_text = on_text, .on_audio = on_audio, .on_event = on_event, .on_disconnect = on_disconnect,
    };
    storage = wasm_pal.malloc(tai_ctx_size());
    rtc = tai_ctx_init(storage, &cfg);
    return rtc && tai_connect(rtc) == TAI_OK && !disconnected ? 0 : 8;
}

EMSCRIPTEN_KEEPALIVE int browser_send(size_t len)
{
    if (!rtc || disconnected || !len || len > 4096 || atomic_exchange(&replying, true)) return 9;
    int rc = tai_send_text(rtc, (const char *)input, len);
    mbedtls_platform_zeroize(input, len);
    return rc == TAI_OK && !disconnected ? 0 : 9;
}

EMSCRIPTEN_KEEPALIVE int browser_audio_start(void)
{
    if (!rtc || disconnected || atomic_exchange(&replying, true)) return 9;
    return tai_send_audio_start(rtc, TAI_AUDIO_OPUS, 1, 16, 16000) == TAI_OK ? 0 : 9;
}

EMSCRIPTEN_KEEPALIVE int browser_audio_chunk(size_t len)
{
    if (!rtc || disconnected || !replying || len != 80) return 9;
    int rc = tai_send_audio_chunk(rtc, input, len);
    mbedtls_platform_zeroize(input, len);
    return rc == TAI_OK && !disconnected ? 0 : 9;
}

EMSCRIPTEN_KEEPALIVE int browser_audio_end(void)
{
    if (!rtc || disconnected || !replying) return 9;
    return tai_send_audio_end(rtc) == TAI_OK && !disconnected ? 0 : 9;
}

EMSCRIPTEN_KEEPALIVE void browser_close(void)
{
    disconnected = true;
    replying = false;
    if (rtc) {
        tai_disconnect(rtc);
        tai_ctx_deinit(rtc);
        rtc = NULL;
    }
    wasm_pal.free(storage);
    storage = NULL;
    if (iot) iot_client_deinit(iot);
    iot = NULL;
    mbedtls_platform_zeroize(&session, sizeof(session));
    mbedtls_platform_zeroize(input, sizeof(input));
    browser_tls_free();
}
