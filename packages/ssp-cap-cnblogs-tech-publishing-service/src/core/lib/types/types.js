/**
 * Domain types shared by the API client, the post orchestration layer, and the
 * model-facing tools. Everything here is plain data: no classes, no behavior, so
 * a type can be sent to the model or asserted in a test without importing the
 * rest of the plugin.
 * @module ssp-cnblogs/types
 */
/** `accessPermission` bit values used by the cnblogs backend. */
export const ACCESS_PERMISSION = {
    public: 0,
    login: 1 << 3,
    owner: 1 << 28,
};
/** Post type: 1 = 随笔 (blog post), 2 = 文章 (article). */
export const POST_TYPE_BLOG_POST = 1;
export const POST_TYPE_ARTICLE = 2;
//# sourceMappingURL=types.js.map