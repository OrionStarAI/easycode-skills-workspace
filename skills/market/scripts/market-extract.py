#!/usr/bin/env python3
"""Validate and install one ZIP skill without executing archive contents.

Only POSIX systems with dirfd operations and an exclusive rename primitive are
supported. All parent path components must be trusted and not group/world
writable. Processes with the same effective UID (and privileged processes) are
outside this isolation boundary.
"""
import ctypes
import errno
import os
import re
import secrets
import stat
import struct
import sys
import zipfile

MAX_ENTRIES = 2000
MAX_EXPANDED = 128 * 1024 * 1024
MAX_FILE = 50 * 1024 * 1024
MAX_RATIO = 200
NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,127}\Z')


def fail(message):
    raise ValueError(message)


def directory_flags():
    if os.name != 'posix' or not all(hasattr(os, x) for x in ('O_DIRECTORY', 'O_NOFOLLOW')):
        fail('Secure directory operations are not supported on this platform')
    if not all(f in os.supports_dir_fd for f in (os.open, os.mkdir, os.unlink, os.rmdir, os.stat)) or os.listdir not in os.supports_fd:
        fail('Secure directory operations are not supported on this platform')
    return os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | getattr(os, 'O_CLOEXEC', 0)


def trusted_parent(path):
    """Open each component without following links; reject replaceable paths."""
    flags = directory_flags()
    components = os.path.abspath(path).split(os.sep)[1:]
    fd = os.open('/', flags)
    try:
        for i in range(len(components) + 1):
            st = os.fstat(fd)
            if st.st_uid not in (0, os.geteuid()) or st.st_mode & 0o022:
                fail('Unsafe installation parent or ancestor (ownership or writable permissions)')
            if i == len(components):
                if st.st_uid != os.geteuid():
                    fail('Installation parent must be owned by the current user')
                return fd
            next_fd = os.open(components[i], flags, dir_fd=fd)
            os.close(fd)
            fd = next_fd
    except BaseException:
        os.close(fd)
        raise


def rename_exclusive(parent_fd, source, destination):
    libc = ctypes.CDLL(None, use_errno=True)
    if sys.platform == 'darwin':
        func = libc.renameatx_np
        flag = 4  # RENAME_EXCL
    elif sys.platform.startswith('linux'):
        func = libc.renameat2
        flag = 1  # RENAME_NOREPLACE
    else:
        fail('Atomic no-overwrite installation is not supported on this platform')
    func.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
    func.restype = ctypes.c_int
    if func(parent_fd, os.fsencode(source), parent_fd, os.fsencode(destination), flag) != 0:
        code = ctypes.get_errno()
        if code in (errno.EEXIST, errno.ENOTEMPTY):
            fail('Skill destination already exists')
        raise OSError(code, os.strerror(code))


def clean_directory(fd):
    """Remove only entries beneath the already-open private stage directory."""
    for name in os.listdir(fd):
        st = os.stat(name, dir_fd=fd, follow_symlinks=False)
        if stat.S_ISDIR(st.st_mode):
            child = os.open(name, directory_flags(), dir_fd=fd)
            try:
                clean_directory(child)
            finally:
                os.close(child)
            os.rmdir(name, dir_fd=fd)
        else:
            os.unlink(name, dir_fd=fd)


def open_subdirectory(fd, parts):
    current = os.dup(fd)
    try:
        for part in parts:
            try:
                os.mkdir(part, 0o700, dir_fd=current)
            except FileExistsError:
                pass
            child = os.open(part, directory_flags(), dir_fd=current)
            os.close(current)
            current = child
        return current
    except BaseException:
        os.close(current)
        raise


def install(archive, parent, expected_name):
    if not NAME.fullmatch(expected_name) or expected_name in ('.', '..'):
        fail('Invalid skill name')
    with zipfile.ZipFile(archive) as z:
        entries = z.infolist()
        if not entries or len(entries) > MAX_ENTRIES:
            fail('Archive has an invalid number of entries')
        seen = set()
        payload = []
        expanded = 0
        for info in entries:
            name = info.filename
            if (not name or '\x00' in info.orig_filename or '\\' in name or name.startswith('/')
                    or re.match(r'^[A-Za-z]:', name)):
                fail('Archive contains an unsafe path')
            parts = name.rstrip('/').split('/')
            if any(part in ('', '.', '..') for part in parts):
                fail('Archive contains an unsafe path')
            key = '/'.join(parts).casefold()
            if key in seen:
                fail('Archive contains duplicate paths')
            seen.add(key)
            mode = info.external_attr >> 16
            kind = stat.S_IFMT(mode)
            if kind not in (0, stat.S_IFDIR if info.is_dir() else stat.S_IFREG):
                fail('Archive contains a link or special file')
            extra = info.extra
            while extra:
                if len(extra) < 4:
                    fail('Archive contains invalid extra fields')
                tag, length = struct.unpack_from('<HH', extra)
                if len(extra) < 4 + length or tag in (0x000d, 0x5855, 0x756e):
                    fail('Archive contains unsafe or invalid extra fields')
                extra = extra[4 + length:]
            if info.flag_bits & 1:
                fail('Encrypted archives are not supported')
            expanded += info.file_size
            if info.file_size > MAX_FILE or expanded > MAX_EXPANDED or (info.file_size and info.file_size > max(1, info.compress_size) * MAX_RATIO):
                fail('Archive exceeds extraction limits')
            if parts[0] != '__MACOSX' and parts[-1] != '.DS_Store':
                payload.append((info, parts))
        root_skill = any(parts == ['SKILL.md'] and not info.is_dir() for info, parts in payload)
        if root_skill:
            prefix = []
        else:
            roots = {parts[0] for _, parts in payload}
            if len(roots) != 1:
                fail('Archive must contain one top-level skill folder')
            root = next(iter(roots))
            if not any(parts == [root, 'SKILL.md'] and not info.is_dir() for info, parts in payload):
                fail('Archive must contain SKILL.md at the skill root')
            prefix = [root]
        parent_fd = trusted_parent(parent)
        stage = None
        stage_fd = None
        try:
            # Probe support before creating anything. A missing libc symbol fails closed.
            if sys.platform == 'darwin':
                getattr(ctypes.CDLL(None), 'renameatx_np')
            elif sys.platform.startswith('linux'):
                getattr(ctypes.CDLL(None), 'renameat2')
            else:
                fail('Atomic no-overwrite installation is not supported on this platform')
            for _ in range(10):
                candidate = '.market-' + secrets.token_hex(16)
                try:
                    os.mkdir(candidate, 0o700, dir_fd=parent_fd)
                    stage = candidate
                    break
                except FileExistsError:
                    continue
            if stage is None:
                fail('Unable to create a private installation stage')
            stage_fd = os.open(stage, directory_flags(), dir_fd=parent_fd)
            for info, parts in payload:
                parts = parts[len(prefix):]
                if not parts:
                    continue
                if info.is_dir():
                    fd = open_subdirectory(stage_fd, parts)
                    os.close(fd)
                    continue
                fd = open_subdirectory(stage_fd, parts[:-1])
                try:
                    out = os.open(parts[-1], os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | getattr(os, 'O_CLOEXEC', 0), 0o600, dir_fd=fd)
                    with os.fdopen(out, 'wb') as dst, z.open(info) as src:
                        total = 0
                        while True:
                            chunk = src.read(1024 * 1024)
                            if not chunk:
                                break
                            total += len(chunk)
                            if total > info.file_size or total > MAX_FILE:
                                fail('Archive exceeds extraction limits')
                            dst.write(chunk)
                        if total != info.file_size:
                            fail('Archive has an invalid file size')
                        executable = (info.external_attr >> 16) & 0o111 if info.create_system == 3 else 0
                        os.fchmod(dst.fileno(), 0o644 | executable)
                finally:
                    os.close(fd)
            rename_exclusive(parent_fd, stage, expected_name)
            stage = None
        finally:
            if stage_fd is not None:
                try:
                    if stage is not None:
                        clean_directory(stage_fd)
                finally:
                    os.close(stage_fd)
            if stage is not None:
                os.rmdir(stage, dir_fd=parent_fd)
            os.close(parent_fd)
    return expected_name


try:
    print(install(sys.argv[1], sys.argv[2], sys.argv[3]))
except (ValueError, OSError, zipfile.BadZipFile, RuntimeError, NotImplementedError, AttributeError) as error:
    print('Install failed: ' + str(error), file=sys.stderr)
    sys.exit(1)
