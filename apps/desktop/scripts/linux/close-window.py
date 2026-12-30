# Asks a window to close, as the X in its title bar does. Without a window manager there is no title
# bar, and xdotool can only destroy a window, which its program is never asked about.
#
#   python3 close-window.py <window id>
import ctypes
import sys

x11 = ctypes.CDLL("libX11.so.6")
x11.XOpenDisplay.restype = ctypes.c_void_p
x11.XInternAtom.restype = ctypes.c_ulong


class ClientMessage(ctypes.Structure):
    _fields_ = [
        ("type", ctypes.c_int),
        ("serial", ctypes.c_ulong),
        ("send_event", ctypes.c_int),
        ("display", ctypes.c_void_p),
        ("window", ctypes.c_ulong),
        ("message_type", ctypes.c_ulong),
        ("format", ctypes.c_int),
        ("data", ctypes.c_long * 5),
        # An event of any kind takes this much room.
        ("rest", ctypes.c_long * 24),
    ]


window = ctypes.c_ulong(int(sys.argv[1]))
display = ctypes.c_void_p(x11.XOpenDisplay(None))
if not display:
    sys.exit("There is no screen.")
protocols, please_close = (
    x11.XInternAtom(display, name, False) for name in (b"WM_PROTOCOLS", b"WM_DELETE_WINDOW")
)
CLIENT_MESSAGE, NOW = 33, 0
message = ClientMessage(
    type=CLIENT_MESSAGE,
    window=window,
    message_type=protocols,
    format=32,
    data=(please_close, NOW, 0, 0, 0),
)
if not x11.XSendEvent(display, window, False, ctypes.c_long(0), ctypes.byref(message)):
    sys.exit("The message could not be sent.")
x11.XCloseDisplay(display)
