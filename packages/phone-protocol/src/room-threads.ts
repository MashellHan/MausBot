/** Who owns a room thread: the person currently accountable for seeing it through. */
export interface RoomThreadOwner {
  id: string;
  name: string;
  email?: string;
}
