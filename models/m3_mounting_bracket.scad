include <BOSL2/std.scad>

// Dimensions de l'équerre (mm)
width = 44; // [20:2:120]
base_len = 42; // [20:2:120]
arm_height = 46; // [20:2:120]
thickness = 4.5; // [2.5:0.5:10]
fillet_r = 4; // [1:0.5:12]

// Trous de fixation M3 / M4
hole_d = 3.4; // [2.4:0.2:6.6]
countersink_d = 6.6; // [4.0:0.2:12.0]
hole_spacing = 24; // [10:2:90]
gusset_thick = 4.0; // [2:0.5:8]
$fn = 24; // [12:4:64]

module countersunk_bore(depth) {
    union() {
        down(0.5) cyl(d=hole_d, h=depth + 1, anchor=BOTTOM);
        up(depth - 1.8) cyl(d1=hole_d, d2=countersink_d, h=2.0, anchor=BOTTOM);
    }
}

diff() {
    union() {
        // Semelle horizontale sur Z=0
        cuboid([width, base_len, thickness],
               rounding=fillet_r,
               edges="Z",
               anchor=BOTTOM+FRONT);

        // Montant vertical arrière
        cuboid([width, thickness, arm_height],
               rounding=fillet_r,
               edges="Y",
               except_edges=BOTTOM,
               anchor=BOTTOM+FRONT);

        // Goussets de renfort latéraux anti-flexion
        xflip_copy(offset=width/2 - gusset_thick/2 - 2)
        up(thickness - 0.1)
        fwd(-thickness + 0.1)
        wedge([gusset_thick, base_len - thickness - 3, arm_height - thickness - 4],
              anchor=BOTTOM+FRONT);
    }

    // Perçages sur la semelle
    tag("remove")
    back(base_len * 0.62)
    xcopies(spacing=min(hole_spacing, width - 12), n=2)
    countersunk_bore(thickness);

    // Perçages sur le montant vertical
    tag("remove")
    up(arm_height * 0.64)
    xcopies(spacing=min(hole_spacing, width - 12), n=2)
    xrot(-90)
    countersunk_bore(thickness);
}
