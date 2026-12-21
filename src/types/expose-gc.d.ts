declare module "expose-gc/function" {
    /** Runs a full garbage collection (v8's gc(), exposed without --expose-gc). */
    const gc: () => void;
    export = gc;
}
