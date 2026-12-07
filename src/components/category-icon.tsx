import {
  AirVent, Bike, Bolt, Boxes, Car, CarBattery, Cog, Disc3, Droplet, Droplets, FlaskConical, Fuel, Funnel, Gauge, LifeBuoy, MoveVertical, Snowflake, SprayCan, Thermometer, Tractor, Truck,
  Wind, Wrench, Zap,
  type LucideIcon,
} from 'lucide-react';

/** Keys stored in categories.icon. Add here to make a new icon selectable in the admin. */
export const CATEGORY_ICONS: Record<string, { icon: LucideIcon; label: string }> = {
  engine: { icon: Droplet, label: 'Λάδι κινητήρα' },
  car: { icon: Car, label: 'Αυτοκίνητο' },
  moto: { icon: Bike, label: 'Μοτοσυκλέτα' },
  twostroke: { icon: Zap, label: 'Δίχρονο' },
  truck: { icon: Truck, label: 'Φορτηγό' },
  tractor: { icon: Tractor, label: 'Τρακτέρ' },
  gear: { icon: Cog, label: 'Κιβώτιο' },
  atf: { icon: Gauge, label: 'Αυτόματο κιβώτιο' },
  hydraulic: { icon: Wrench, label: 'Υδραυλικά' },
  coolant: { icon: Snowflake, label: 'Αντιψυκτικό' },
  fluids: { icon: Droplets, label: 'Υγρά' },
  brake: { icon: Thermometer, label: 'Υγρά φρένων' },
  chemicals: { icon: FlaskConical, label: 'Χημικά' },
  fuel: { icon: Fuel, label: 'Καύσιμο' },
  spray: { icon: SprayCan, label: 'Σπρέι' },
  grease: { icon: Boxes, label: 'Γράσα' },
  parts: { icon: Bolt, label: 'Ανταλλακτικά' },
  filter: { icon: Funnel, label: 'Φίλτρο' },
  air: { icon: Wind, label: 'Φίλτρο αέρα' },
  cabin: { icon: AirVent, label: 'Φίλτρο καμπίνας' },
  spark: { icon: Zap, label: 'Μπουζί' },
  battery: { icon: CarBattery, label: 'Μπαταρία' },
  suspension: { icon: MoveVertical, label: 'Αμορτισέρ' },
  pads: { icon: Disc3, label: 'Τακάκια' },
  clutch: { icon: LifeBuoy, label: 'Συμπλέκτης' },
};

export function CategoryIcon({ name, className }: { name?: string | null; className?: string }) {
  const Icon = (name && CATEGORY_ICONS[name]?.icon) || Droplet;
  return <Icon className={className} aria-hidden="true" />;
}
