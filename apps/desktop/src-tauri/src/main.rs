// A release build is a windowed program, with no console behind it.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    motionwright_desktop::run();
}
