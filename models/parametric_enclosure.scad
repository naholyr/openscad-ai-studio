include <BOSL2/std.scad>

// Dimensions intérieures du boîtier (mm)
inner_w = 72; // [30:2:160]
inner_d = 48; // [30:2:140]
inner_h = 22; // [12:1:80]
wall = 2.4; // [1.6:0.4:5]
corner_r = 4; // [1:0.5:12]

// Entretoises de fixation M3
standoff_dx = 58; // [20:1:140]
standoff_dy = 34; // [20:1:120]
standoff_h = 5; // [2:0.5:15]
insert_hole_d = 4.0; // [2.8:0.1:5.0]

// Aérations latérales et capot
add_vents = true;
show_lid = true;
lid_clearance = 0.25; // [0.15:0.05:0.5]
$fn = 24; // [12:4:64]

outer_w = inner_w + 2 * wall;
outer_d = inner_d + 2 * wall;
outer_h = inner_h + wall;

module enclosure_base() {
    diff() {
        cuboid([outer_w, outer_d, outer_h],
               rounding=corner_r,
               edges="Z",
               anchor=BOTTOM) {
            // Cavité intérieure
            tag("remove")
            up(wall)
            position(BOTTOM)
            cuboid([inner_w, inner_d, inner_h + 1],
                   rounding=max(0.5, corner_r - wall),
                   edges="Z",
                   anchor=BOTTOM);

            // Feuillure pour emboîtement du capot
            tag("remove")
            down(2.2)
            position(TOP)
            cuboid([inner_w + wall, inner_d + wall, 2.5],
                   rounding=max(0.5, corner_r - wall/2),
                   edges="Z",
                   anchor=BOTTOM);

            // Ouies de ventilation sur le flanc avant/arrière
            if (add_vents) {
                tag("remove")
                position(CENTER)
                xcopies(spacing=6, n=7)
                cuboid([2.4, outer_d + 2, inner_h * 0.52], rounding=1.1, edges="Y");
            }
        }
    }

    // 4 entretoises internes pour inserts laiton M3
    up(wall - 0.1)
    grid_copies(spacing=[standoff_dx, standoff_dy], n=[2, 2]) {
        diff() {
            cyl(d=8.2, h=standoff_h + 0.1, chamfer2=0.4, anchor=BOTTOM)
            tag("remove")
            up(0.6)
            position(BOTTOM)
            cyl(d=insert_hole_d, h=standoff_h + 1, anchor=BOTTOM);
        }
    }
}

module enclosure_lid() {
    lip_w = inner_w + wall - 2 * lid_clearance;
    lip_d = inner_d + wall - 2 * lid_clearance;

    cuboid([outer_w, outer_d, wall],
           rounding=corner_r,
           edges="Z",
           anchor=BOTTOM) {
        position(TOP)
        cuboid([lip_w, lip_d, 2.0],
               rounding=max(0.5, corner_r - wall/2),
               edges="Z",
               anchor=BOTTOM);
    }
}

enclosure_base();

if (show_lid) {
    right(outer_w + 10)
    enclosure_lid();
}
