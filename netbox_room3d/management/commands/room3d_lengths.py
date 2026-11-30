from django.core.management.base import BaseCommand, CommandError
from django.db import transaction

from netbox_room3d.cables import STATUS_OK, adopt_lengths, room_cables, update_lengths, write_cable_lengths
from netbox_room3d.models import Room


class Command(BaseCommand):
    help = (
        'Write the computed lengths into the NetBox cables of the rooms: cables without a length get one, cables '
        'whose length the plugin keeps up to date are updated. Lengths typed by hand are left alone, unless '
        '--overwrite is given.'
    )

    def add_arguments(self, parser):
        parser.add_argument('--room', type=int, action='append', metavar='ID',
                            help='only this room (its id); may be given several times')
        parser.add_argument('--overwrite', action='store_true',
                            help='write every routed cable, lengths typed by hand included')
        parser.add_argument('--dry-run', action='store_true',
                            help='show what would be written, write nothing')

    def handle(self, *args, **options):
        rooms = Room.objects.select_related('location').order_by('pk')
        if options['room']:
            rooms = rooms.filter(pk__in=options['room'])
            missing = set(options['room']) - set(rooms.values_list('pk', flat=True))
            if missing:
                raise CommandError(f'No room with id {", ".join(map(str, sorted(missing)))}.')

        total = 0
        for room in rooms:
            with transaction.atomic():
                routed = sum(1 for cable in room_cables(room, None) if cable['status'] == STATUS_OK)
                if options['overwrite']:
                    written = write_cable_lengths(room, None, 'all', overwrite=True)
                    adopted = 0
                else:
                    adopted = adopt_lengths(room)
                    written = update_lengths(room, mode='managed')
                if options['dry_run']:
                    transaction.set_rollback(True)
            total += written
            self.stdout.write(
                f'{room} (id {room.pk}): {routed} cables routed, {written} lengths '
                f'{"to write" if options["dry_run"] else "written"}'
                + (f', {adopted} already right and now kept up to date' if adopted else '')
            )
        self.stdout.write(self.style.SUCCESS(
            f'{total} lengths {"would be written" if options["dry_run"] else "written"}.'
        ))
