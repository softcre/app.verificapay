import type { Profile } from "@/lib/database.types";

/**
 * Motivo que ve un usuario suspendido al intentar entrar. A los cajeros los
 * suspende el dueño del comercio; a los dueños, la administración de
 * VerificaPay.
 */
export function suspendedMessage(role: Profile["role"] | null | undefined) {
  return role === "employee"
    ? "Tu acceso fue suspendido por el dueño del comercio. Consultale a él para volver a ingresar."
    : "Tu cuenta está suspendida. Comunicate con VerificaPay para más información.";
}
