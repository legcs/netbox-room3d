from netbox.plugins import PluginConfig

__version__ = '0.1.0'


class Room3DConfig(PluginConfig):
    name = 'netbox_room3d'
    verbose_name = 'Room 3D'
    description = '3D view of rooms: rack placement, cable trays and automatic cable lengths'
    version = __version__
    author = 'netbox-room3d'
    base_url = 'room3d'
    min_version = '4.7.0'
    default_settings = {
        # Dimensions used when a rack has no outer dimensions set in NetBox (millimetres)
        'default_rack_width': 600,
        'default_rack_depth': 1000,
        # Added to the height of the rack units when the outer height is unknown (plinth + roof)
        'default_rack_extra_height': 150,

        # Cable routing (millimetres)
        # How far from its centre a rack may reach a tray
        'max_rack_to_tray': 1500,
        # Trays whose ends or corners come this close to another tray are joined
        'tray_junction_tolerance': 200,
        # Cables may go from a rack to the next one over their tops when they stand this close
        'rack_to_rack': True,
        'rack_to_rack_gap': 50,
        # Inside a rack, a cable goes from the middle of the face of the device to a corner of the rack, then
        # up or down that corner. Which face and which side is chosen on each rack placement; this is how far
        # inside the walls of the rack the cables are.
        'rack_side_inset': 40,

        # Lengths written by the server, without opening the 3D view, when cables, racks, devices or trays
        # change: 'managed' fills the cables without a length and keeps up to date those the plugin wrote (or
        # whose length was the computed one); 'missing' only fills the cables without a length; 'off' leaves
        # lengths to the buttons of the 3D view. Lengths typed by hand are never changed.
        'auto_lengths': 'managed',
        # Where that computation runs: True hands it to NetBox's background worker (netbox-rq), so a save does
        # not wait for the cables of a large room; False computes it in the request, once it is committed. Without
        # a worker reachable, it is computed in the request.
        'auto_lengths_background': True,

        # Recommended length = route x (1 + slack_percent / 100) + 2 x termination_slack
        'slack_percent': 10,
        'termination_slack': 300,
        # Lengths cables can be bought in, in metres
        'standard_lengths': [0.5, 1, 1.5, 2, 3, 5, 7.5, 10, 15, 20, 25, 30, 40, 50, 75, 100],

        # Tray fill: share of the section of a tray that cables may take, in percent
        'max_fill_percent': 40,
        # Outer diameter of a cable by NetBox cable type, in millimetres. A key also covers the types that start
        # with it ("mmf" covers "mmf-om4"); the longest matching key wins.
        'cable_diameters': {
            'cat3': 5, 'cat5': 5.5, 'cat6': 6.5, 'cat6a': 7.5, 'cat7': 8, 'cat8': 8.5,
            'mrj21-trunk': 12,
            'dac-passive': 6, 'dac-active': 5,
            'aoc': 3, 'mmf': 3, 'smf': 3,
            'coaxial': 7, 'rg-': 7, 'lmr-': 7,
            'power': 10, 'usb': 4,
        },
        'default_cable_diameter': 6,
        # Longest cable that works, by cable type, in metres (same matching as above). No entry, no check.
        'max_lengths': {
            'cat3': 100, 'cat5': 100, 'cat6': 100, 'cat7': 100, 'cat8': 30,
            'dac-passive': 7, 'dac-active': 15,
            'aoc': 100,
            'mmf-om1': 33, 'mmf-om2': 82, 'mmf-om3': 300, 'mmf-om4': 400, 'mmf-om5': 400, 'mmf': 82,
            'smf': 10000,
            'usb': 5,
        },

        # End-to-end links through patch panels.
        # Loss of a mated connector pair (one per patch panel crossed), in dB
        'connector_loss_db': 0.75,
        # Fibre, by cable type (same matching as above): [attenuation in dB/km, highest loss of the channel in dB]
        # (10GBASE-SR over OM3 and OM4, 10GBASE-LR over single mode)
        'fibre_loss': {
            'mmf-om3': [3.0, 2.6], 'mmf-om4': [3.0, 2.9], 'mmf-om5': [3.0, 2.9], 'mmf': [3.5, 2.6],
            'smf': [0.4, 6.2],
        },
        # Copper channel: highest number of connections (patch panels crossed)
        'max_copper_connections': 4,
    }

    def ready(self):
        super().ready()
        # Lengths kept up to date when cables, racks, devices or trays change
        from . import signals  # noqa: F401


config = Room3DConfig
