package work.tbruce.agymobile

import android.app.Application
import work.tbruce.agymobile.tsnet.TsnetController
import work.tbruce.agymobile.update.AppUpdater

class AgyMobileApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        TsnetController.initialize(this)
        AppUpdater.initialize(this)
    }
}
