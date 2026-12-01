"""Keep pinentry configuration usable across Fleet's Linux and macOS hosts."""
import shlex
import shutil
import sys


def portable_agent_config(content):
    lines = []
    configured = False
    for line in content.splitlines(keepends=True):
        if line.strip().startswith('pinentry-program '):
            words = shlex.split(line, comments=True)
            if len(words) == 2 and shutil.which(words[1]) is None:
                # Let GnuPG use its local default when another host's path is absent.
                continue
            configured = True
        lines.append(line)
    if not configured and sys.platform == 'darwin':
        pinentry = shutil.which('pinentry-mac')
        if pinentry:
            if lines and not lines[-1].endswith('\n'):
                lines[-1] += '\n'
            lines.append('pinentry-program ' + pinentry + '\n')
    return ''.join(lines)
