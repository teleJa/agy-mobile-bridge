package work.tbruce.agymobile.qr

import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Bundle
import android.view.View
import android.widget.ImageButton
import android.widget.TextView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.journeyapps.barcodescanner.CaptureActivity
import com.journeyapps.barcodescanner.DecoratedBarcodeView
import work.tbruce.agymobile.R

/**
 * Offline portrait QR scanner backed by ZXing (`zxing-android-embedded`),
 * zero Google Play Services / ML Kit dependency.
 */
class QrCaptureActivity : CaptureActivity() {

    private var barcodeView: DecoratedBarcodeView? = null
    private var torchEnabled = false

    override fun onCreate(savedInstanceState: Bundle?) {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        @Suppress("DEPRECATION")
        window.statusBarColor = Color.TRANSPARENT
        @Suppress("DEPRECATION")
        window.navigationBarColor = Color.TRANSPARENT
        WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }
        super.onCreate(savedInstanceState)
    }

    override fun initializeContent(): DecoratedBarcodeView {
        setContentView(R.layout.activity_qr_capture)

        val scanner = findViewById<DecoratedBarcodeView>(R.id.zxing_barcode_scanner)
        barcodeView = scanner

        val topBar = findViewById<View>(R.id.qrTopBar)
        val bottomBar = findViewById<View>(R.id.qrBottomBar)
        val backButton = findViewById<ImageButton>(R.id.btnQrBack)
        val torchButton = findViewById<TextView>(R.id.btnQrTorch)

        val initialTopPadding = topBar.paddingTop
        val initialBottomPadding = bottomBar.paddingBottom

        ViewCompat.setOnApplyWindowInsetsListener(findViewById(R.id.qrRoot)) { _, windowInsets ->
            val bars = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            topBar.setPadding(
                topBar.paddingLeft,
                initialTopPadding + bars.top,
                topBar.paddingRight,
                topBar.paddingBottom
            )
            bottomBar.setPadding(
                bottomBar.paddingLeft,
                bottomBar.paddingTop,
                bottomBar.paddingRight,
                initialBottomPadding + bars.bottom
            )
            windowInsets
        }

        backButton.setOnClickListener { finish() }

        val hasFlash = packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_FLASH)
        if (hasFlash) {
            torchButton.visibility = View.VISIBLE
            torchButton.setOnClickListener {
                torchEnabled = !torchEnabled
                if (torchEnabled) {
                    scanner.setTorchOn()
                    torchButton.setText(R.string.qr_torch_off)
                } else {
                    scanner.setTorchOff()
                    torchButton.setText(R.string.qr_torch_on)
                }
            }
        } else {
            torchButton.visibility = View.GONE
        }

        return scanner
    }

    override fun onPause() {
        if (torchEnabled) {
            barcodeView?.setTorchOff()
            torchEnabled = false
        }
        super.onPause()
    }
}
