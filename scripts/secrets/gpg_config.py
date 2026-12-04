"""Keep pinentry on the terminal across Fleet's Linux and macOS hosts."""
import shutil


def portable_agent_config(content):
    """Replace any pinentry-program with this host's pinentry-curses, if installed."""
    lines = [line for line in content.splitlines(keepends=True)
             if not line.strip().startswith('pinentry-program ')]
    pinentry = shutil.which('pinentry-curses')
    if pinentry:
        if lines and not lines[-1].endswith('\n'):
            lines[-1] += '\n'
        lines.insert(0, 'pinentry-program ' + pinentry + '\n')
    return ''.join(lines)
