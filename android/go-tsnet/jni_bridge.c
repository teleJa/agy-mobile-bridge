//go:build android && cgo

#include <jni.h>
#include <stdlib.h>
#include "_cgo_export.h"

static jstring consumeGoString(JNIEnv *env, char *goStr) {
    if (goStr == NULL) {
        return (*env)->NewStringUTF(env, "{\"ok\":false,\"error\":\"null native response\",\"code\":\"NATIVE_ERROR\"}");
    }
    jstring result = (*env)->NewStringUTF(env, goStr);
    AgyTsnetFreeString(goStr);
    return result;
}

JNIEXPORT jstring JNICALL
Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeStart(
        JNIEnv *env, jclass cls, jstring filesDir, jstring hostname) {
    (void)cls;
    const char *cDir = filesDir != NULL ? (*env)->GetStringUTFChars(env, filesDir, NULL) : NULL;
    const char *cHost = hostname != NULL ? (*env)->GetStringUTFChars(env, hostname, NULL) : NULL;

    char *res = AgyTsnetStart((char *)(cDir != NULL ? cDir : ""), (char *)(cHost != NULL ? cHost : ""));

    if (cDir != NULL) {
        (*env)->ReleaseStringUTFChars(env, filesDir, cDir);
    }
    if (cHost != NULL) {
        (*env)->ReleaseStringUTFChars(env, hostname, cHost);
    }
    return consumeGoString(env, res);
}

JNIEXPORT jstring JNICALL
Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeStop(
        JNIEnv *env, jclass cls) {
    (void)cls;
    return consumeGoString(env, AgyTsnetStop());
}

JNIEXPORT jstring JNICALL
Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeGetState(
        JNIEnv *env, jclass cls) {
    (void)cls;
    return consumeGoString(env, AgyTsnetGetState());
}

JNIEXPORT jstring JNICALL
Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeConnectQr(
        JNIEnv *env, jclass cls, jstring qrRaw) {
    (void)cls;
    const char *cQr = qrRaw != NULL ? (*env)->GetStringUTFChars(env, qrRaw, NULL) : NULL;
    char *res = AgyTsnetConnectQr((char *)(cQr != NULL ? cQr : ""));
    if (cQr != NULL) {
        (*env)->ReleaseStringUTFChars(env, qrRaw, cQr);
    }
    return consumeGoString(env, res);
}

JNIEXPORT jstring JNICALL
Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeDisconnectTarget(
        JNIEnv *env, jclass cls) {
    (void)cls;
    return consumeGoString(env, AgyTsnetDisconnectTarget());
}

JNIEXPORT jstring JNICALL
Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeProbeTarget(
        JNIEnv *env, jclass cls, jstring targetOrigin) {
    (void)cls;
    const char *cTarget = targetOrigin != NULL ? (*env)->GetStringUTFChars(env, targetOrigin, NULL) : NULL;
    char *res = AgyTsnetProbeTarget((char *)(cTarget != NULL ? cTarget : ""));
    if (cTarget != NULL) {
        (*env)->ReleaseStringUTFChars(env, targetOrigin, cTarget);
    }
    return consumeGoString(env, res);
}

JNIEXPORT jstring JNICALL
Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeLogoutAndReset(
        JNIEnv *env, jclass cls) {
    (void)cls;
    return consumeGoString(env, AgyTsnetLogoutAndReset());
}

JNIEXPORT jstring JNICALL
Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeGetRecentLogs(
        JNIEnv *env, jclass cls, jint maxBytes) {
    (void)cls;
    return consumeGoString(env, AgyTsnetGetRecentLogs((int)maxBytes));
}

JNIEXPORT jstring JNICALL
Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeNotifyNetworkChanged(
        JNIEnv *env, jclass cls) {
    (void)cls;
    return consumeGoString(env, AgyTsnetNotifyNetworkChanged());
}

JNIEXPORT jstring JNICALL
Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeCheckUpdate(
        JNIEnv *env, jclass cls, jstring targetOrigin, jint currentVersionCode, jint deviceSdk) {
    (void)cls;
    const char *cTarget = targetOrigin != NULL ? (*env)->GetStringUTFChars(env, targetOrigin, NULL) : NULL;
    char *res = AgyTsnetCheckUpdate(
            (char *)(cTarget != NULL ? cTarget : ""),
            (int)currentVersionCode,
            (int)deviceSdk);
    if (cTarget != NULL) {
        (*env)->ReleaseStringUTFChars(env, targetOrigin, cTarget);
    }
    return consumeGoString(env, res);
}

JNIEXPORT jstring JNICALL
Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeDownloadUpdate(
        JNIEnv *env, jclass cls, jstring targetOrigin, jint expectedVersionCode,
        jstring expectedSha256, jlong expectedSize) {
    (void)cls;
    const char *cTarget = targetOrigin != NULL ? (*env)->GetStringUTFChars(env, targetOrigin, NULL) : NULL;
    const char *cSha = expectedSha256 != NULL ? (*env)->GetStringUTFChars(env, expectedSha256, NULL) : NULL;
    char *res = AgyTsnetDownloadUpdate(
            (char *)(cTarget != NULL ? cTarget : ""),
            (int)expectedVersionCode,
            (char *)(cSha != NULL ? cSha : ""),
            (long long)expectedSize);
    if (cTarget != NULL) {
        (*env)->ReleaseStringUTFChars(env, targetOrigin, cTarget);
    }
    if (cSha != NULL) {
        (*env)->ReleaseStringUTFChars(env, expectedSha256, cSha);
    }
    return consumeGoString(env, res);
}

JNIEXPORT jstring JNICALL
Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeGetUpdateProgress(
        JNIEnv *env, jclass cls) {
    (void)cls;
    return consumeGoString(env, AgyTsnetGetUpdateProgress());
}

JNIEXPORT jstring JNICALL
Java_work_tbruce_agymobile_tsnet_TsnetNative_nativeCancelUpdate(
        JNIEnv *env, jclass cls) {
    (void)cls;
    return consumeGoString(env, AgyTsnetCancelUpdate());
}
