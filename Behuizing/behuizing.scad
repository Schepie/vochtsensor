// ============================================================================
// Ergonomic Wrist Enclosure v8 - Dedicated + and GND Battery Cable Slots
// Components: 502030 LiPo, TP4056 V1.3, ESP32-C3 SuperMini, Grove GSR v1.2, 1N5819
// ============================================================================

$fn = 48;

// --- VIEW & PRINT OPTIONS ---
view_mode       = "print_bed";  // "assembly", "exploded", "print_bed"
print_part      = "all";       // For "print_bed": "all", "body", "lid", "tray"

show_components = true;        // Show 3D electronics & battery wires
show_body       = true;        // Show main case body
show_tray       = true;        // Show TP4056 separator tray
show_lid        = true;        // Show snap-fit lid
lid_transparent = true;        // Semi-transparent lid for inspection
use_gsr_pins    = true;        // Alignment pins for Grove GSR mounting ears

// --- MAIN DIMENSIONS (mm) ---
inner_l  = 56.0;       // X: -28.0 to +28.0
inner_w  = 45.0;       // Y: -22.5 to +22.5
inner_h  = 12.8;       // Z: internal height
wall     = 2.0;
bottom_t = 1.6;
corner_r = 5.5;
tol      = 0.25;

outer_l  = inner_l + 2*wall;
outer_w  = inner_w + 2*wall;
total_h  = bottom_t + inner_h; // 14.4 mm
lid_t    = 1.6;

// --- COMPARTMENT & COMPONENT COORDINATES ---
mid_x   = 5.0;
mid_y   = 0.0;
div_w   = 1.2;
lipo_h  = 5.6;         // Clear height under TP4056 separator tray
tray_t  = 1.0;

// Wrist strap lugs (for 20-22 mm elastic/velcro strap)
strap_w      = 22.0;
strap_slot_l = 4.0;
bar_thick    = 2.6;
lug_h        = 6.0;

// Shared centers for mounts and 3D mockups
lipo_cx = -11.8;  lipo_cy =  11.0;
tray_cx = -11.1;  tray_cy =  11.15;
tp_cx   = -14.4;  tp_cy   =  11.15;  tp_z = bottom_t + lipo_h + tray_t; // Z = 8.2
esp_cx  = -13.2;  esp_cy  = -11.0;   esp_z = bottom_t + 2.0;            // Z = 3.6
gsr_cx  =  16.0;  gsr_cy  =  -9.5;   gsr_z = bottom_t + 2.0;            // Z = 3.6

// Y-offset of the two dedicated battery cable slots (+ and GND) relative to tray_cy
wire_slot_dy = 6.2;

// ============================================================================
// HELPERS
// ============================================================================
module rounded_rect_2d(l, w, r) {
    hull() {
        for (x = [-l/2 + r, l/2 - r])
            for (y = [-w/2 + r, w/2 - r])
                translate([x, y]) circle(r = r);
    }
}

module rounded_box(l, w, h, r) {
    linear_extrude(height = h)
        rounded_rect_2d(l, w, r);
}

module wire_path(pts, d = 1.2) {
    for (i = [0 : len(pts) - 2]) {
        hull() {
            translate(pts[i])     sphere(d = d, $fn = 16);
            translate(pts[i + 1]) sphere(d = d, $fn = 16);
        }
    }
}

// ============================================================================
// 1. MAIN CASE BODY
// ============================================================================
module case_body() {
    arm_w = 3.0;

    difference() {
        union() {
            rounded_box(outer_l, outer_w, total_h, corner_r);

            // Solid base for both wrist strap lugs
            for (side = [-1, 1]) {
                translate([side * (outer_l/2), 0, 0])
                    hull() {
                        translate([-side * 1.0, -strap_w/2 - arm_w, 0])
                            cube([1.0, strap_w + 2*arm_w, lug_h]);
                        translate([side * (strap_slot_l + bar_thick - 1.5), -strap_w/2 - arm_w + 1.5, 0])
                            cylinder(r=1.5, h=lug_h);
                        translate([side * (strap_slot_l + bar_thick - 1.5),  strap_w/2 + arm_w - 1.5, 0])
                            cylinder(r=1.5, h=lug_h);
                    }
            }
        }

        // Main cavity
        translate([0, 0, bottom_t])
            rounded_box(inner_l, inner_w, inner_h + 1, corner_r - wall);

        // Lid snap-fit recess
        translate([0, 0, total_h - 1.4])
            rounded_box(inner_l + 1.2, inner_w + 1.2, 2.0, corner_r - wall + 0.6);

        // Through-slots for the wrist strap
        for (side = [-1, 1]) {
            translate([side * (outer_l/2 + strap_slot_l/2 - 0.05), 0, lug_h/2])
                cube([strap_slot_l + 0.1, strap_w, lug_h + 4], center=true);
        }

        // Micro-USB charging cutout (aligned with TP4056)
        translate([-outer_l/2, tp_cy, tp_z + 1.2 + 1.4])
            rotate([0, 90, 0])
                hull() {
                    translate([0, -2.5, -1]) cylinder(d=3.8, h=wall+4);
                    translate([0,  2.5, -1]) cylinder(d=3.8, h=wall+4);
                }

        // Finger electrode cable exit (top-right)
        translate([outer_l/2, 13.5, bottom_t + 8.5])
            rotate([0, 90, 0])
                cylinder(d=3.4, h=wall+4, center=true);
        translate([outer_l/2, 13.5, bottom_t + 10.8])
            cube([wall+4, 2.8, 4.6], center=true);
    }

    // --- LIPO BAY DIVIDER WALLS (with + and GND cable pass-through notches) ---
    difference() {
        // Vertical wall at mid_x (top half)
        translate([mid_x, (mid_y - div_w/2 + inner_w/2)/2, bottom_t - 0.2 + (lipo_h + 0.2)/2])
            cube([div_w, inner_w/2 - (mid_y - div_w/2) + 0.2, lipo_h + 0.2], center=true);

        // Two cable notches aligned with BAT+ (-dy) and BAT- (+dy)
        for (sy = [-wire_slot_dy, wire_slot_dy]) {
            translate([mid_x, tray_cy + sy, bottom_t + lipo_h - 1.2])
                cube([div_w + 1.0, 4.6, 3.0], center=true);
        }
    }

    // Horizontal wall separating LiPo from ESP32-C3
    translate([(-inner_l/2 + mid_x + div_w/2)/2, mid_y, bottom_t - 0.2 + (lipo_h + 0.2)/2])
        cube([mid_x + div_w/2 - (-inner_l/2) + 0.2, div_w, lipo_h + 0.2], center=true);

    // Top support ledge for tp_tray along +Y wall
    translate([(-24.5 + (mid_x - div_w/2))/2, inner_w/2 - 0.5, bottom_t - 0.2 + (lipo_h + 0.2)/2])
        cube([(mid_x - div_w/2) - (-24.5), 1.2, lipo_h + 0.2], center=true);

    // --- BOTTOM-LEFT: ESP32-C3 SUPERMINI CRADLE ---
    esp_l = 22.8 + tol;
    esp_w = 18.2 + tol;
    translate([esp_cx, esp_cy, bottom_t - 0.2])
        linear_extrude(height = 2.2)
            difference() {
                square([esp_l + 2.4, esp_w + 2.4], center=true);
                square([esp_l - 2.4, esp_w - 2.4], center=true);
            }
    translate([esp_cx, esp_cy, bottom_t + 1.9])
        linear_extrude(height = 1.5)
            difference() {
                square([esp_l + 2.4, esp_w + 2.4], center=true);
                square([esp_l, esp_w], center=true);
                translate([-esp_l/2 - 0.6, 0])
                    square([3.0, 9.6], center=true);
            }

    // --- BOTTOM-RIGHT: GROVE GSR V1.2 MOUNT ---
    translate([gsr_cx, gsr_cy, bottom_t - 0.2])
        linear_extrude(height = 2.2)
            difference() {
                square([20.0, 20.0], center=true);
                square([15.2, 15.2], center=true);
            }

    if (use_gsr_pins) {
        for (dy = [-10.0, 10.0]) {
            translate([gsr_cx, gsr_cy + dy, bottom_t - 0.2]) {
                cylinder(d=4.2, h=2.2);
                translate([0, 0, 2.0]) cylinder(d=1.9, h=2.5);
            }
        }
    }

    // --- TOP-RIGHT: STRAIN RELIEF POSTS FOR ELECTRODE CABLE ---
    translate([14.0, 15.5, bottom_t - 0.2]) cylinder(d=2.8, h=9.0);
    translate([20.5, 10.0, bottom_t - 0.2]) cylinder(d=2.8, h=9.0);
}

// ============================================================================
// 2. TP4056 SEPARATOR TRAY (with open + and GND wire slots)
// ============================================================================
module tp_tray() {
    tray_l   = 33.2;  // Spans X = -27.7 to +5.5 (1.1 mm bearing on mid_x)
    tray_w   = 22.1;
    tp_l     = 26.2 + tol;
    tp_w     = 17.2 + tol;
    tp_rel_x = tp_cx - tray_cx; // -3.3 mm

    // Base plate with two open-ended slots behind BAT+ and BAT-
    linear_extrude(height = tray_t)
        difference() {
            hull() {
                translate([-tray_l/2 + 3.4,  tray_w/2 - 3.4]) circle(r=3.4);
                translate([ tray_l/2 - 0.5,  tray_w/2 - 0.5]) square([1, 1], center=true);
                translate([-tray_l/2 + 0.5, -tray_w/2 + 0.5]) square([1, 1], center=true);
                translate([ tray_l/2 - 0.5, -tray_w/2 + 0.5]) square([1, 1], center=true);
            }
            // Dedicated wire slots: -wire_slot_dy for BAT+ (red), +wire_slot_dy for BAT- (black)
            for (sy = [-wire_slot_dy, wire_slot_dy]) {
                translate([13.6, sy])
                    square([7.2, 5.0], center=true); // Open from X=+10.0 to right edge
            }
        }

    // Top & bottom PCB guide rails (stop before the wire slots)
    translate([tp_rel_x, 0, tray_t - 0.1])
        linear_extrude(height = 1.9) {
            for (sy = [-1, 1]) {
                translate([0, sy * (tp_w/2 + 0.6)])
                    square([tp_l, 1.2], center=true);
            }
            // Centered backstop between BAT+ and BAT- (leaves both solder pads open!)
            translate([tp_l/2 + 0.7, 0])
                square([1.4, 6.4], center=true);
        }
}

// ============================================================================
// 3. SNAP-FIT LID (Y-mirrored for closing onto case_body)
// ============================================================================
module case_lid() {
    lip_h   = 1.3;
    lid_tol = 0.22;

    difference() {
        union() {
            rounded_box(outer_l, outer_w, lid_t, corner_r);
            translate([0, 0, lid_t - 0.1])
                linear_extrude(height = lip_h + 0.1)
                    difference() {
                        rounded_rect_2d(inner_l + 1.2 - lid_tol, inner_w + 1.2 - lid_tol, corner_r - wall + 0.6);
                        rounded_rect_2d(inner_l - 2.0, inner_w - 2.0, corner_r - wall);
                    }
        }

        // Calibration hole above GSR trimpot
        translate([gsr_cx + 6.0, -(gsr_cy - 6.0), -1])
            cylinder(d=3.2, h=lid_t + 2);

        // Pry notch
        translate([0, -outer_w/2, 0.6])
            cube([8.0, 2.0, 1.2], center=true);
    }

    // Hold-down pillars (Y-mirrored: (x, y) lands on (x, -y) inside case)
    // 1. Lands directly on the centered TP4056 backstop post
    translate([-0.5, -tp_cy, lid_t - 0.2]) cylinder(d=2.6, h=4.5);
    // 2. Lands on TP4056 front corner (IN+ side)
    translate([-24.5, -4.5, lid_t - 0.2])  cylinder(d=2.6, h=5.1);
    // 3. Lands on ESP32-C3 free corner
    translate([-4.5,   4.0, lid_t - 0.2])  cylinder(d=2.6, h=9.6);
    // 4. Lands on Grove GSR free corner
    translate([ 9.5,  17.5, lid_t - 0.2])  cylinder(d=2.6, h=9.2);
}

// ============================================================================
// 4. OPTIONAL 3D COMPONENT MOCKUPS
// ============================================================================
module mock_lipo() {
    color("Silver")
        translate([-1.25, 0, 2.5])
            cube([27.5, 20.0, 5.0], center=true);
    color([0.9, 0.72, 0.05])
        translate([13.75, 0, 2.3])
            cube([2.5, 20.0, 4.6], center=true);
}

module mock_tp4056() {
    color([0.1, 0.35, 0.75])
        translate([0, 0, 0.6])
            cube([26.2, 17.2, 1.2], center=true);
    color("LightGray")
        translate([-11.8, 0, 1.2 + 1.4])
            cube([5.2, 7.6, 2.8], center=true);
    color([0.15, 0.15, 0.15])
        translate([3.0, -1.0, 1.2 + 0.8])
            cube([5.0, 4.0, 1.6], center=true);
    // Modified 10k RPROG axial resistor (IN- / BAT- side)
    color([0.2, 0.55, 0.85])
        translate([-3.5, 6.2, 1.2 + 1.2])
            rotate([0, 90, 0])
                cylinder(d=2.2, h=6.5, center=true);
    // BAT+ and BAT- solder pads
    color("Gold") {
        translate([11.8, -wire_slot_dy, 1.22]) cylinder(d=2.2, h=0.2);
        translate([11.8,  wire_slot_dy, 1.22]) cylinder(d=2.2, h=0.2);
    }
    color("Red")
        translate([1.0, -5.5, 1.2 + 0.4])
            cube([1.6, 1.0, 0.8], center=true);
}

module mock_battery_wires(exp = 0) {
    // Red (+) wire from LiPo PCM up through the lower slot to BAT+
    color([0.85, 0.12, 0.12])
        wire_path([
            [lipo_cx + 15.0, lipo_cy - 1.2, bottom_t + 2.5],
            [3.2,            tp_cy - wire_slot_dy, bottom_t + 4.8],
            [2.0,            tp_cy - wire_slot_dy, tp_z + 1.5 + exp * 18],
            [tp_cx + 11.8,   tp_cy - wire_slot_dy, tp_z + 1.5 + exp * 20]
        ], d = 1.2);

    // Black (GND) wire from LiPo PCM up through the upper slot to BAT-
    color([0.12, 0.12, 0.12])
        wire_path([
            [lipo_cx + 15.0, lipo_cy + 1.2, bottom_t + 2.5],
            [3.2,            tp_cy + wire_slot_dy, bottom_t + 4.8],
            [2.0,            tp_cy + wire_slot_dy, tp_z + 1.5 + exp * 18],
            [tp_cx + 11.8,   tp_cy + wire_slot_dy, tp_z + 1.5 + exp * 20]
        ], d = 1.2);
}

module mock_esp32c3() {
    color([0.08, 0.28, 0.65])
        translate([0, 0, 0.6])
            cube([22.5, 18.0, 1.2], center=true);
    color("LightGray")
        translate([-8.2, 0, 1.2 + 1.6])
            cube([7.4, 9.0, 3.2], center=true);
    color([0.15, 0.15, 0.15])
        translate([1.5, 0, 1.2 + 0.5])
            rotate([0, 0, 45])
                cube([5.0, 5.0, 1.0], center=true);
    color([0.85, 0.15, 0.15])
        translate([9.6, 0, 1.2 + 0.6])
            cube([2.2, 5.0, 1.2], center=true);
    color("Gold")
        for (sy = [-7.8, 7.8])
            translate([0, sy, 0.6])
                cube([20.0, 1.6, 1.3], center=true);
}

module mock_grove_gsr() {
    color([0.1, 0.4, 0.78])
        linear_extrude(height = 1.6)
            difference() {
                union() {
                    square([20.0, 20.0], center=true);
                    translate([0,  10.0]) circle(d=4.4);
                    translate([0, -10.0]) circle(d=4.4);
                }
                translate([0,  10.0]) circle(d=2.2);
                translate([0, -10.0]) circle(d=2.2);
            }
    color("Ivory")
        translate([-6.2, 0, 1.6 + 3.25])
            cube([7.6, 10.0, 6.5], center=true);
    color("Ivory")
        translate([5.2, 6.2, 1.6 + 2.4])
            cube([5.8, 7.6, 4.8], center=true);
    color([0.15, 0.15, 0.15])
        translate([1.0, 0.5, 1.6 + 0.8])
            cube([4.0, 8.6, 1.6], center=true);
    color("Silver")
        translate([6.0, -6.0, 1.6 + 1.2])
            cylinder(d=3.6, h=2.4, center=true);
}

module mock_diode_1n5819() {
    color([0.18, 0.18, 0.18])
        rotate([0, 90, 0]) cylinder(d=2.7, h=5.2, center=true);
    color("Silver") {
        translate([1.4, 0, 0]) rotate([0, 90, 0]) cylinder(d=2.76, h=0.9, center=true);
        rotate([0, 90, 0]) cylinder(d=0.8, h=11.0, center=true);
    }
}

// ============================================================================
// RENDER LOGIC
// ============================================================================
if (view_mode == "print_bed") {
    if (print_part == "body" || print_part == "all")
        color([0.22, 0.30, 0.42]) case_body();

    if (print_part == "lid" || print_part == "all")
        translate(print_part == "all" ? [0, outer_w + 14, 0] : [0, 0, 0])
            color([0.22, 0.30, 0.42]) case_lid();

    if (print_part == "tray" || print_part == "all")
        translate(print_part == "all" ? [outer_l + 24, 0, 0] : [0, 0, 0])
            color([0.22, 0.30, 0.42]) tp_tray();

} else {
    exp = (view_mode == "exploded") ? 1 : 0;

    if (show_body)
        color([0.22, 0.30, 0.42]) case_body();

    if (show_components) {
        translate([lipo_cx, lipo_cy, bottom_t])
            mock_lipo();

        translate([esp_cx, esp_cy, esp_z])
            mock_esp32c3();

        translate([gsr_cx, gsr_cy, gsr_z])
            mock_grove_gsr();

        translate([12.5, 6.0, bottom_t + 2.5])
            mock_diode_1n5819();

        mock_battery_wires(exp);
    }

    if (show_tray)
        translate([tray_cx, tray_cy, bottom_t + lipo_h + exp * 12])
            color([0.30, 0.40, 0.54]) tp_tray();

    if (show_components)
        translate([tp_cx, tp_cy, tp_z + exp * 20])
            mock_tp4056();

    if (show_lid) {
        lid_z = total_h + lid_t + exp * 32;
        if (lid_transparent) {
            color([0.25, 0.38, 0.52, 0.32])
                translate([0, 0, lid_z])
                    rotate([180, 0, 0])
                        case_lid();
        } else {
            color([0.22, 0.30, 0.42])
                translate([0, 0, lid_z])
                    rotate([180, 0, 0])
                        case_lid();
        }
    }
}