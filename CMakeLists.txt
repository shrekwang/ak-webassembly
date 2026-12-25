cmake_minimum_required(VERSION 3.20)
project(ak_webassembly C)
if(NOT EMSCRIPTEN)
    message(FATAL_ERROR "Configure with emcmake cmake")
endif()
set(CMAKE_C_STANDARD 11)
set(root ${CMAKE_CURRENT_SOURCE_DIR}/deps/agentic-kit)
if(NOT EXISTS "${root}/third_party/mbedtls/framework/CMakeLists.txt" OR
   NOT EXISTS "${root}/third_party/coreHTTP/source/dependency/3rdparty/llhttp/src/llhttp.c")
    message(FATAL_ERROR "Run sh fetch-sdk.sh before configuring")
endif()
set(deps ${root}/third_party)
set(iot ${root}/modules/iot-client)
set(rtc ${root}/modules/rtc-tcp-client)
set(http ${deps}/coreHTTP/source)
set(llhttp ${http}/dependency/3rdparty/llhttp)
set(mqtt ${deps}/coreMQTT/source)

add_compile_options(-pthread)
add_compile_definitions(AGENTIC_KIT_LOG_LEVEL=0)
include(GNUInstallDirs)
find_package(Perl REQUIRED)
find_package(Python3 REQUIRED COMPONENTS Interpreter)
set(MBEDTLS_PYTHON_EXECUTABLE ${Python3_EXECUTABLE})
set(GEN_FILES ON)
set(MBEDTLS_DIR ${deps}/mbedtls)
set(MBEDTLS_USER_CONFIG_FILE ${CMAKE_CURRENT_SOURCE_DIR}/sdk/src/mbedtls_browser.h)
add_subdirectory(${MBEDTLS_DIR}/3rdparty mbedtls/3rdparty EXCLUDE_FROM_ALL)
add_subdirectory(${MBEDTLS_DIR}/library mbedtls/library EXCLUDE_FROM_ALL)

add_executable(browser
    sdk/src/bindings.c sdk/src/browser_tls.c sdk/src/pal_wasm.c
    ${root}/common/log.c ${root}/common/rng.c ${root}/common/tls.c
    ${rtc}/src/tai_attrs.c ${rtc}/src/tai_client.c ${rtc}/src/tai_crypto.c
    ${rtc}/src/tai_packet.c ${rtc}/src/tai_pkt_log.c ${rtc}/src/tai_protocol.c
    ${rtc}/src/tai_transport.c
    ${iot}/src/atop.c ${iot}/src/atop_base.c ${iot}/src/cipher_wrapper.c
    ${iot}/src/http_client_interface.c ${iot}/src/iot_ai_ctrl.c ${iot}/src/iot_atop.c
    ${iot}/src/iot_client.c ${iot}/src/iot_client_message.c ${iot}/src/iot_dns.c
    ${iot}/src/iot_dp.c ${iot}/src/iot_ota.c ${iot}/src/iot_ota_verify.c ${iot}/src/mqtt.c
    ${deps}/cJSON/cJSON.c
    ${http}/core_http_client.c ${llhttp}/src/api.c ${llhttp}/src/http.c ${llhttp}/src/llhttp.c
    ${mqtt}/core_mqtt.c ${mqtt}/core_mqtt_serializer.c ${mqtt}/core_mqtt_state.c)
# Check the ATOP envelope before cJSON can truncate escaped NULs in a token.
set_source_files_properties(${iot}/src/atop_base.c PROPERTIES COMPILE_DEFINITIONS cJSON_Parse=browser_parse_json)
# The dedicated RTC pthread already blocks on idle reads. Do not sleep between TTS packets.
target_compile_definitions(browser PRIVATE CJSON_NESTING_LIMIT=32
    AGENTIC_KIT_TAI_WORKER_POLL_CAP_MS=200 AGENTIC_KIT_TAI_WORKER_YIELD_MS=0)
target_include_directories(browser PRIVATE
    ${root}/common ${root}/pal ${rtc}/include ${iot}/include ${iot}/src ${deps}/cJSON
    ${http}/include ${http}/interface ${llhttp}/include ${mqtt}/include ${mqtt}/interface)
target_link_libraries(browser PRIVATE mbedtls)
set_target_properties(browser PROPERTIES SUFFIX .mjs RUNTIME_OUTPUT_DIRECTORY ${CMAKE_BINARY_DIR}/sdk)
target_link_options(browser PRIVATE -pthread --no-entry -sENVIRONMENT=worker
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sPTHREAD_POOL_SIZE=1 -sPTHREAD_POOL_SIZE_STRICT=2
    -sSTACK_SIZE=1048576 -sDEFAULT_PTHREAD_STACK_SIZE=1048576 -sINITIAL_MEMORY=33554432
    -sABORTING_MALLOC=0 -sFILESYSTEM=0 -sEXPORTED_RUNTIME_METHODS=HEAPU8,PThread,UTF8ToString
    --extern-pre-js ${CMAKE_CURRENT_SOURCE_DIR}/sdk/src/import.js)
set_property(TARGET browser APPEND PROPERTY LINK_DEPENDS ${CMAKE_CURRENT_SOURCE_DIR}/sdk/src/import.js)

set(sdk_assets agentic-kit.js validation.js voice.js capture.worklet.js
    sdk.worker.js transport.js tcp-tunnel.worker.js)
add_custom_target(sdk DEPENDS browser
    COMMAND ${CMAKE_COMMAND} -E copy_if_different ${sdk_assets} ${CMAKE_BINARY_DIR}/sdk
    WORKING_DIRECTORY ${CMAKE_CURRENT_SOURCE_DIR}/sdk VERBATIM)
add_custom_target(demo ALL DEPENDS sdk
    COMMAND ${CMAKE_COMMAND} -E copy_directory ${CMAKE_BINARY_DIR}/sdk ${CMAKE_BINARY_DIR}/demo/sdk
    COMMAND ${CMAKE_COMMAND} -E copy_if_different index.html chat.css chat.js
        presenter.html presenter.css presenter.js deck.js sample-slides.html ${CMAKE_BINARY_DIR}/demo
    WORKING_DIRECTORY ${CMAKE_CURRENT_SOURCE_DIR}/demo VERBATIM)

enable_testing()
add_test(NAME transport COMMAND node --test ${CMAKE_CURRENT_SOURCE_DIR}/test/transport.test.mjs)
add_test(NAME wasm_chromium COMMAND ${Python3_EXECUTABLE} -B
    ${CMAKE_CURRENT_SOURCE_DIR}/test/browser_test.py ${CMAKE_BINARY_DIR}/demo)
set_tests_properties(wasm_chromium PROPERTIES TIMEOUT 120 RUN_SERIAL TRUE)
