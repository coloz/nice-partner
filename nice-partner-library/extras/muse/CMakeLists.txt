cmake_minimum_required(VERSION 3.20)
set(MUSE_GADGET_SDK "$ENV{MUSE_GADGET_SDK}" CACHE PATH "Checkout of facebookincubator/muse-gadget-sdk")
get_filename_component(gadget "${MUSE_GADGET_SDK}/esp32" ABSOLUTE)
if(NOT EXISTS "${gadget}/cmake/project.cmake")
    message(FATAL_ERROR "Set MUSE_GADGET_SDK to the Muse Gadget SDK checkout (see README.md).")
endif()
if(NOT IDF_TARGET)
    if(DEFINED ENV{IDF_TARGET})
        set(IDF_TARGET "$ENV{IDF_TARGET}")
    else()
        set(IDF_TARGET esp32s3)
    endif()
endif()
set(devkit_profile "${gadget}/devices/sdkconfig.espressif-s3-devkitc-1")
set(NICEPARTNER_BOARD_DEFAULTS "${devkit_profile}"
    CACHE FILEPATH "Muse Link board profile matching the target and physical hardware")
set(NICEPARTNER_ARDUINO_DIR "" CACHE PATH "Optional Arduino-ESP32 component for Arduino sketches")
set(NICEPARTNER_SKETCH "${CMAKE_CURRENT_LIST_DIR}/../../examples/VoiceStarterMuse/VoiceStarterMuse.ino"
    CACHE FILEPATH "Sketch providing setup() and loop()")
file(TO_CMAKE_PATH "${gadget}" gadget)
file(WRITE "${CMAKE_BINARY_DIR}/muse-paths.defaults"
    "CONFIG_PARTITION_TABLE_CUSTOM_FILENAME=\"${gadget}/partitions.csv\"\n"
    "CONFIG_SECURE_BOOT_SIGNING_KEY=\"${gadget}/dev_signing_key.pem\"\n")
set(SDKCONFIG_DEFAULTS
    "${gadget}/sdkconfig.defaults"
    "${CMAKE_BINARY_DIR}/muse-paths.defaults"
    "${NICEPARTNER_BOARD_DEFAULTS}"
    "${CMAKE_CURRENT_LIST_DIR}/sdkconfig.defaults")
if(NICEPARTNER_BOARD_DEFAULTS STREQUAL devkit_profile)
    if(NOT IDF_TARGET STREQUAL "esp32s3")
        message(FATAL_ERROR "Select a matching NICEPARTNER_BOARD_DEFAULTS profile for ${IDF_TARGET}.")
    endif()
    file(WRITE "${CMAKE_BINARY_DIR}/nicepartner-devkit.defaults"
        "CONFIG_MUSE_DEVICE_MODEL_ID=\"nicepartner-s3-voice\"\n"
        "CONFIG_MUSE_DEVICE_MODEL_NAME=\"NicePartner ESP32-S3 voice\"\n")
    list(APPEND SDKCONFIG_DEFAULTS "${CMAKE_BINARY_DIR}/nicepartner-devkit.defaults")
endif()
if(NICEPARTNER_ARDUINO_DIR)
    if(CMAKE_HOST_WIN32)
        # Arduino's transitive include paths can exceed the Win32 command limit.
        set(CMAKE_NINJA_FORCE_RESPONSE_FILE ON CACHE INTERNAL "Use Ninja response files")
    endif()
    list(APPEND EXTRA_COMPONENT_DIRS "${NICEPARTNER_ARDUINO_DIR}")
    list(APPEND SDKCONFIG_DEFAULTS "${CMAKE_CURRENT_LIST_DIR}/arduino.defaults")
endif()
include("${gadget}/cmake/project.cmake")
project(nice-partner-muse)
include("${gadget}/cmake/validate_config.cmake")

if(CONFIG_MUSE_ENABLED OR CONFIG_HOMEHUB_VOICE OR CONFIG_HOMEHUB_DEV_SKIP_ATTESTATION)
    message(FATAL_ERROR "This example owns voice input and requires the Link profile with normal VM authentication.")
endif()
idf_component_get_property(main_lib main COMPONENT_LIB)
set(voice "${gadget}/components/muse")
set(library "${CMAKE_CURRENT_LIST_DIR}/../../src")
file(TO_CMAKE_PATH "${NICEPARTNER_SKETCH}" sketch)
configure_file("${CMAKE_CURRENT_LIST_DIR}/sketch.cpp.in" "${CMAKE_BINARY_DIR}/nicepartner_sketch.cpp" @ONLY)
target_sources(${main_lib} PRIVATE
    "${voice}/muse_chat_link.c" "${voice}/muse_chat_text.c" "${voice}/muse_text.c"
    "${library}/NicePartner.cpp" "${library}/MuseVoice.cpp"
    "${CMAKE_CURRENT_LIST_DIR}/link_voice.c" "${CMAKE_BINARY_DIR}/nicepartner_sketch.cpp")
target_include_directories(${main_lib} PRIVATE "${library}" "${voice}")
set(muse_definitions NICEPARTNER_MUSE_SDK_BUILD=1 MUSE=1)
if(NICEPARTNER_ARDUINO_DIR)
    get_filename_component(arduino_component "${NICEPARTNER_ARDUINO_DIR}" NAME)
    idf_component_get_property(arduino_lib "${arduino_component}" COMPONENT_LIB)
    target_link_libraries(${main_lib} PRIVATE ${arduino_lib})
    # Esp.cpp includes IDF 6.0's C register definitions with partial initializers.
    set_property(SOURCE "${NICEPARTNER_ARDUINO_DIR}/cores/esp32/Esp.cpp"
        TARGET_DIRECTORY ${arduino_lib} APPEND PROPERTY COMPILE_OPTIONS -Wno-error=missing-field-initializers)
    # Both SDKs provide the same linker wrapper. Home Link owns boot recovery
    # and records panics before calling ESP-IDF's handler.
    set_property(SOURCE "${NICEPARTNER_ARDUINO_DIR}/cores/esp32/esp32-hal-misc.c"
        TARGET_DIRECTORY ${arduino_lib} APPEND PROPERTY COMPILE_DEFINITIONS
        __wrap_esp_panic_handler=nicepartner_unused_arduino_panic_wrapper)
else()
    list(APPEND muse_definitions NICEPARTNER_MUSE_NATIVE=1)
endif()
set_property(SOURCE "${library}/NicePartner.cpp" "${library}/MuseVoice.cpp"
    "${CMAKE_BINARY_DIR}/nicepartner_sketch.cpp" TARGET_DIRECTORY ${main_lib}
    APPEND PROPERTY COMPILE_DEFINITIONS ${muse_definitions})
target_link_options(${main_lib} INTERFACE "-Wl,--wrap=noise_ctrl_init")
