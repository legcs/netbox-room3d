from django.utils.translation import gettext_lazy as _

from utilities.choices import ChoiceSet


class RotationChoices(ChoiceSet):
    """
    Direction faced by the front of a rack, in degrees, clockwise when the room is seen from above
    with its origin at the top left corner. At 0 the front faces the Y = 0 wall.
    """
    ROTATION_0 = 0
    ROTATION_90 = 90
    ROTATION_180 = 180
    ROTATION_270 = 270

    CHOICES = (
        (ROTATION_0, _('0° (front towards Y = 0)')),
        (ROTATION_90, _('90° (front towards X max)')),
        (ROTATION_180, _('180° (front towards Y max)')),
        (ROTATION_270, _('270° (front towards X = 0)')),
    )


class TrayTypeChoices(ChoiceSet):
    TYPE_LADDER = 'ladder'
    TYPE_BASKET = 'basket'
    TYPE_TRUNKING = 'trunking'
    TYPE_CONDUIT = 'conduit'

    CHOICES = (
        (TYPE_LADDER, _('Cable ladder')),
        (TYPE_BASKET, _('Wire basket')),
        (TYPE_TRUNKING, _('Trunking')),
        (TYPE_CONDUIT, _('Conduit')),
    )


class TrayCategoryChoices(ChoiceSet):
    """
    What a tray may carry. Power and data cables are kept apart: a tray reserved for one refuses the other.
    """
    CATEGORY_ANY = 'any'
    CATEGORY_DATA = 'data'
    CATEGORY_POWER = 'power'

    CHOICES = (
        (CATEGORY_ANY, _('Any cable')),
        (CATEGORY_DATA, _('Data only')),
        (CATEGORY_POWER, _('Power only')),
    )


class CableSideChoices(ChoiceSet):
    """
    Side of a rack its cables run along, seen from the front of the rack.
    """
    SIDE_RIGHT = 'right'
    SIDE_LEFT = 'left'

    CHOICES = (
        (SIDE_RIGHT, _('Right')),
        (SIDE_LEFT, _('Left')),
    )


class CableFaceChoices(ChoiceSet):
    """
    Face of a rack its cables are plugged on and leave from.
    """
    FACE_FRONT = 'front'
    FACE_REAR = 'rear'

    CHOICES = (
        (FACE_FRONT, _('Front')),
        (FACE_REAR, _('Rear')),
    )
