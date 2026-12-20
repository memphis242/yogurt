# Toolchain file for the libopus build inside audiopus_sys (see .cargo/config.toml). audiopus_sys links from
# <install>/lib, while CMake's GNUInstallDirs installs into lib64 on Fedora, RHEL, openSUSE and Arch-likes: pinning the
# library folder to lib makes the install land where the link step looks, on every distribution.
set(CMAKE_INSTALL_LIBDIR lib CACHE PATH "libopus installs its library into <prefix>/lib")
