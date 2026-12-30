/** Whether an organization may add a model server of its own. A build that bars them answers no. */
export interface AiHostPort {
  mayAdd(organizationId: string): Promise<boolean>;
}

export const aiHosts: AiHostPort = {
  mayAdd: async () => true,
};
