import { APIError, createAuthMiddleware, addOAuthServerContext, getOAuthState } from "better-auth/api";

const registrationRoles = new Set(["customer", "seller"]);

function validateRegistrationRole(role) {
    if (!registrationRoles.has(role)) {
        throw APIError.from("BAD_REQUEST", {
            message: "Choose either the customer or seller account type.",
            code: "INVALID_REGISTRATION_ROLE",
        });
    }
    return role;
}

export const registrationRolesPlugin = {
    id: "registration-roles",
    init() {
        return {
            options: {
                databaseHooks: {
                    user: {
                        create: {
                            async before(_user, ctx) {
                                if (ctx?.path === "/sign-up/email") {
                                    return { data: { role: validateRegistrationRole(ctx.body?.accountType) } };
                                }
                                const role = (await getOAuthState())?.serverContext?.registrationRole;
                                if (registrationRoles.has(role)) return { data: { role } };
                            },
                        },
                    },
                },
            },
        };
    },
    hooks: {
        before: [
            {
                matcher: (ctx) => ctx.path === "/sign-up/email",
                handler: createAuthMiddleware(async (ctx) => {
                    if (Object.hasOwn(ctx.body, "role")) {
                        throw APIError.from("BAD_REQUEST", {
                            message: "Account roles cannot be assigned directly.",
                            code: "INVALID_REGISTRATION_ROLE",
                        });
                    }
                    validateRegistrationRole(ctx.body.accountType);
                }),
            },
            {
                matcher: (ctx) => ctx.path === "/sign-in/social",
                handler: createAuthMiddleware(async (ctx) => {
                    const additionalData = ctx.body.additionalData;
                    if (!additionalData || !Object.hasOwn(additionalData, "registrationRole")) return;
                    const role = validateRegistrationRole(additionalData.registrationRole);
                    await addOAuthServerContext({ registrationRole: role });
                }),
            },
        ],
    },
};
