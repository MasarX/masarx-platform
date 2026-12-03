// Project the final copy; inference and executable configuration keep their input.
export const projectStudioPayload = async (client, payload) => {
  try {
    const { data, error } = await client.rpc("integration_plugin_redact_projection_v1", { p_value: payload });
    if (error) throw error;
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
    return data;
  } catch (error) {
    throw Object.assign(new Error("Studio response projection failed"), { code: error?.code });
  }
};
