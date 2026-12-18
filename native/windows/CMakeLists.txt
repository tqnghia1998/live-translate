cmake_minimum_required(VERSION 3.20)
project(wasapi_loopback LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

add_executable(wasapi_loopback wasapi_loopback.cpp)

target_compile_definitions(wasapi_loopback PRIVATE
    UNICODE
    _UNICODE
    NTDDI_VERSION=0x0A00000B
    _WIN32_WINNT=0x0A00
)

target_link_libraries(wasapi_loopback PRIVATE
    ole32
    mmdevapi
    avrt
    psapi
    runtimeobject
    uuid
)

set_target_properties(wasapi_loopback PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_SOURCE_DIR}/../bin"
    RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_SOURCE_DIR}/../bin"
    RUNTIME_OUTPUT_DIRECTORY_DEBUG "${CMAKE_SOURCE_DIR}/../bin"
)
