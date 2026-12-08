/**
 * A folder of this server as the container engine's host names it. When the server runs in a container whose data folder
 * the host mounts somewhere else, OMB_LOCAL_VM_PATH_MAP=<path here>:<path on the host> maps the path across sides.
 * Without it, or outside that folder, the path is the same on both sides.
 */
export function engineHostPath(path: string, map = process.env.OMB_LOCAL_VM_PATH_MAP): string {
  const [inside, host, extra] = (map ?? "").split(":").map((part) => part.replace(/\/+$/, ""));
  if (extra !== undefined || !inside?.startsWith("/") || !host?.startsWith("/")) return path;
  if (path === inside) return host;
  return path.startsWith(`${inside}/`) ? host + path.slice(inside.length) : path;
}
