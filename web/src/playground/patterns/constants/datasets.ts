const sessions = [
  { session: "Product critique", track: "Design", minutes: 35 },
  { session: "Motion workshop", track: "Design", minutes: 45 },
  { session: "Color and contrast", track: "Design", minutes: 25 },
  { session: "A keyboard-first workflow", track: "Engineering", minutes: 30 },
  { session: "Mobile layouts", track: "Engineering", minutes: 60 },
  { session: "Interviews", track: "Research", minutes: 40 },
  { session: "Reading patterns", track: "Research", minutes: 20 },
];

const rooms = [
  { name: "Cedar", floor: "Ground", seats: 12 },
  { name: "Juniper", floor: "Ground", seats: 15 },
  { name: "Maple", floor: "First", seats: 20 },
  { name: "Sycamore", floor: "First", seats: 6 },
  { name: "Studio", floor: "First", seats: 18 },
  { name: "East hall", floor: "Second", seats: 90 },
  { name: "West hall", floor: "Second", seats: 80 },
];

export const datasets = [
  {
    label: "Sessions",
    singular: "session",
    categoryLabel: "Track",
    quantityLabel: "Minutes",
    rows: sessions.map(({ session, track, minutes }) => ({
      id: session,
      title: session,
      category: track,
      quantity: minutes,
    })),
  },
  {
    label: "Rooms",
    singular: "room",
    categoryLabel: "Floor",
    quantityLabel: "Seats",
    rows: rooms.map(({ name, floor, seats }) => ({ id: name, title: name, category: floor, quantity: seats })),
  },
] as const;
