include <BOSL2/std.scad>
include <BOSL2/gears.scad>

// Paramètres d'engrenage (module métrique)
mod = 1.5; // [0.8:0.1:4.0]
teeth = 24; // [10:1:64]
thickness = 8; // [3:0.5:25]
pressure_angle = 20; // [14.5:0.5:25]
backlash = 0.15; // [0.0:0.05:0.4]

// Moyeu & alésage arbre moteur
bore_d = 5.2; // [3.0:0.1:16.0]
hub_d = 18; // [10:1:40]
hub_h = 6; // [0:1:20]
lightening_holes = true;
$fn = 28; // [16:4:64]

pitch_r = pitch_radius(mod=mod, teeth=teeth);

diff() {
    union() {
        // Pignon à denture développante de cercle (BOSL2 gears)
        spur_gear(
            mod=mod,
            teeth=teeth,
            thickness=thickness,
            pressure_angle=pressure_angle,
            backlash=backlash,
            shaft_diam=bore_d,
            anchor=BOTTOM
        );

        // Moyeu de renfort supérieur
        if (hub_h > 0) {
            up(thickness - 0.1)
            cyl(d=hub_d, h=hub_h + 0.1, chamfer2=0.8, anchor=BOTTOM);
        }
    }

    // Alésage traversant avec chanfrein d'entrée anti pied d'éléphant
    tag("remove") {
        down(0.5)
        cyl(d=bore_d, h=thickness + hub_h + 1, anchor=BOTTOM);

        down(0.01)
        cyl(d1=bore_d + 1.0, d2=bore_d, h=0.6, anchor=BOTTOM);

        // Perçage taraudé M3 radial dans le moyeu (vis sans tête)
        if (hub_h >= 5) {
            up(thickness + hub_h / 2)
            yrot(90)
            cyl(d=2.6, h=hub_d / 2 + 2, anchor=BOTTOM);
        }

        // Évidements d'allègement si le rayon primitif le permet
        if (lightening_holes && pitch_r > hub_d/2 + 8) {
            hole_ring_r = (pitch_r - 3 * mod + hub_d / 2) / 2;
            hole_r = max(2.2, (pitch_r - 3 * mod - hub_d / 2) * 0.28);
            zrot_copies(n=5, r=hole_ring_r)
            down(0.5)
            cyl(r=hole_r, h=thickness + 1, anchor=BOTTOM);
        }
    }
}
